import { DATA_FENCE } from '../agent/persona.js';
import { getDatabaseUrl, LOCAL_USER_ID, withRetry } from '../db.js';
import { env } from '../env.js';
import { BLOCKER_LABELS, type BlockerReasonCode } from '../execution-assistant.js';

export interface PlanningTrajectoryResult {
	promptText: string;
	advisoryCount: number;
	unresolvedBlockerCount: number;
	rejectedMatchCount: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizePgUserId(userId: string): string | null {
	if (userId === 'local') return LOCAL_USER_ID;
	return UUID_RE.test(userId) ? userId : null;
}

function tokenizeForJaccard(text: string): Set<string> {
	const tokens = new Set<string>();
	const runs = text.toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? [];
	for (const run of runs) {
		if (/^[a-z0-9]+$/.test(run)) {
			if (run.length >= 2) tokens.add(run);
			continue;
		}
		if (run.length === 1) {
			tokens.add(run);
			continue;
		}
		for (let i = 0; i + 2 <= run.length; i += 1) {
			tokens.add(run.slice(i, i + 2));
		}
	}
	return tokens;
}

export function jaccardSimilarity(a: string, b: string): number {
	const setA = tokenizeForJaccard(a);
	const setB = tokenizeForJaccard(b);
	if (setA.size === 0 || setB.size === 0) return 0;
	let intersection = 0;
	for (const t of setA) {
		if (setB.has(t)) intersection += 1;
	}
	const union = setA.size + setB.size - intersection;
	return union > 0 ? intersection / union : 0;
}

function sanitizeFenceText(text: string): string {
	return text
		.replace(/[\r\n]+/g, ' ')
		.trim()
		.slice(0, 120);
}

/**
 * 加载规划轨迹反馈（P3）：
 * 1. 同 kind 已完成计划的删减率仅在 >=3/5 轮删减 >50% 时给温和建议（绝不硬截断，不混入 rejected）；
 * 2. rejected 计划仅在目标 Jaccard >= 0.3 时提示教训；
 * 3. task_execution_logs 仅聚合未完成任务（completed = false）的去重阻塞点，并用 DATA_FENCE 隔离用户 note。
 */
export async function loadPlanningTrajectories(
	userId: string,
	kind: 'goal' | 'weekly_legacy',
	goal: string,
): Promise<PlanningTrajectoryResult> {
	if (process.env.AI_TRAJECTORY_FEEDBACK === 'off') {
		return {
			promptText: '',
			advisoryCount: 0,
			unresolvedBlockerCount: 0,
			rejectedMatchCount: 0,
		};
	}
	const pgUid = normalizePgUserId(userId);
	if (!pgUid || !getDatabaseUrl() || env.REPO_MODE === 'json') {
		return {
			promptText: '',
			advisoryCount: 0,
			unresolvedBlockerCount: 0,
			rejectedMatchCount: 0,
		};
	}

	const lines: string[] = [];
	const fencedLines: string[] = [];
	let advisoryCount = 0;
	let unresolvedBlockerCount = 0;
	let rejectedMatchCount = 0;

	try {
		const runs = (await withRetry(
			(sql) => sql`
			SELECT id, goal, status, draft, approved
			FROM plan_runs
			WHERE user_id = ${pgUid}::uuid
				AND kind = ${kind}
				AND status IN ('completed', 'rejected')
			ORDER BY created_at DESC
			LIMIT 12`,
		)) as Array<{
			id: string;
			goal: string;
			status: 'completed' | 'rejected';
			draft: unknown;
			approved: unknown;
		}>;

		const completedWithSubstantialDraft = runs
			.filter(
				(r) =>
					r.status === 'completed' &&
					Array.isArray(r.draft) &&
					r.draft.length >= 6 &&
					Array.isArray(r.approved),
			)
			.slice(0, 5);

		if (completedWithSubstantialDraft.length >= 3) {
			const heavyCutCount = completedWithSubstantialDraft.filter((r) => {
				const draftLen = (r.draft as unknown[]).length;
				const approvedLen = (r.approved as unknown[]).length;
				const deselectedRate = (draftLen - approvedLen) / draftLen;
				return deselectedRate > 0.5;
			}).length;
			if (heavyCutCount >= 3) {
				lines.push('建议优先拆解 6~10 项核心可执行步骤，避免一次生成过多细碎条目。');
				advisoryCount += 1;
			}
		}

		const matchedRejected = runs
			.filter((r) => r.status === 'rejected' && jaccardSimilarity(r.goal, goal) >= 0.3)
			.slice(0, 2);
		for (const r of matchedRejected) {
			fencedLines.push(
				`- 历史曾拒绝相似计划「${sanitizeFenceText(r.goal)}」，请换一种更贴合实际的拆解视角。`,
			);
			rejectedMatchCount += 1;
		}
	} catch {
		// Ignore plan_runs query errors in degraded environments
	}

	try {
		const blockers = (await withRetry(
			(sql) => sql`
			SELECT DISTINCT ON (l.task_id, l.reason_code)
				l.task_id, l.reason_code, l.note, l.day, t.title
			FROM task_execution_logs l
			INNER JOIN tasks t ON t.id = l.task_id
			WHERE l.user_id = ${pgUid}::uuid
				AND t.user_id = ${pgUid}::uuid
				AND t.completed = false
			ORDER BY l.task_id, l.reason_code, l.created_at DESC
			LIMIT 20`,
		)) as Array<{
			task_id: string;
			reason_code: BlockerReasonCode;
			note: string | null;
			day: string;
			title: string;
		}>;

		unresolvedBlockerCount = blockers.length;
		if (blockers.length > 0) {
			const counts = new Map<BlockerReasonCode, number>();
			for (const b of blockers) {
				counts.set(b.reason_code, (counts.get(b.reason_code) ?? 0) + 1);
			}
			const summaryParts = [...counts.entries()]
				.sort((a, b) => b[1] - a[1])
				.map(([code, n]) => `${BLOCKER_LABELS[code] ?? code}（${n} 项未完成任务）`);
			lines.push(`当前未完成任务阻塞分布：${summaryParts.join('；')}。`);
			if ((counts.get('too_big') ?? 0) > 0) {
				lines.push('针对「任务太大」卡点，请把复杂步骤拆成 ≤30 分钟的最小启动动作。');
			}
			for (const b of blockers.slice(0, 3)) {
				const notePart = b.note ? `（备注：${sanitizeFenceText(b.note)}）` : '';
				fencedLines.push(
					`- 未完成任务「${sanitizeFenceText(b.title)}」近期卡点：${BLOCKER_LABELS[b.reason_code] ?? b.reason_code}${notePart}`,
				);
			}
			advisoryCount += 1;
		}
	} catch {
		// Ignore task_execution_logs errors in unmigrated environments
	}

	if (lines.length === 0 && fencedLines.length === 0) {
		return {
			promptText: '',
			advisoryCount: 0,
			unresolvedBlockerCount: 0,
			rejectedMatchCount: 0,
		};
	}

	const sections: string[] = [];
	if (lines.length > 0) {
		sections.push(`【执行轨迹建议】\n${lines.join('\n')}`);
	}
	if (fencedLines.length > 0) {
		sections.push(
			`${DATA_FENCE}\n【未完成阻塞与历史修改明细（数据参考）】\n${fencedLines.join('\n')}`,
		);
	}
	return {
		promptText: sections.join('\n\n'),
		advisoryCount,
		unresolvedBlockerCount,
		rejectedMatchCount,
	};
}
