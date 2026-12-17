import { randomUUID } from 'node:crypto';
import type { Task } from '@todo/shared';
import { chatJSON, getDefaultTextModel } from './ai/client.js';
import { consolidateEpisodicMemory } from './ai/memory-engine.js';
import { extractJSON } from './ai/parse.js';
import { authorizeAiCall, recordAiUsage } from './ai/quota.js';
import { todayBeijing } from './beijing.js';
import { getDatabaseUrl, LOCAL_USER_ID, withRetry } from './db.js';
import { PlanRepo } from './plans/repo.js';
import { PlanService } from './plans/service.js';
import type { PlanView } from './plans/types.js';
import type { TodoRepo } from './repo.js';

export type BlockerReasonCode =
	| 'too_big'
	| 'blocked'
	| 'time_conflict'
	| 'low_energy'
	| 'unclear'
	| 'other';

export const BLOCKER_REASON_CODES: readonly BlockerReasonCode[] = [
	'too_big',
	'blocked',
	'time_conflict',
	'low_energy',
	'unclear',
	'other',
];

export const BLOCKER_LABELS: Record<BlockerReasonCode, string> = {
	too_big: '任务太大，不知从哪下手',
	blocked: '被前置条件或他人阻塞',
	time_conflict: '时间冲突，排不过来',
	low_energy: '精力不足，状态不佳',
	unclear: '目标或验收标准不清',
	other: '其他原因',
};

export interface TaskExecutionLog {
	id: string;
	taskId: string;
	reasonCode: BlockerReasonCode;
	note?: string;
	day: string;
	createdAt: string;
}

export interface TodayFocusItem {
	taskId: string;
	title: string;
	priority: string;
	reason: string;
	nextStep: string;
}

export interface TodayFocusResult {
	today: string;
	items: TodayFocusItem[];
	summary: string;
	degraded: boolean;
	aiGenerated: boolean;
}

export interface PlanDiagnosis {
	runId: string;
	kind: 'goal' | 'weekly_legacy';
	status: PlanView['status'];
	targetDate: string | null;
	daysRemaining: number | null;
	totalItems: number;
	completedItems: number;
	missingItems: number;
	overdueItems: number;
	completionRate: number;
	riskLevel: 'on_track' | 'at_risk' | 'delayed';
	phases: Array<{
		phaseId: string | null;
		title: string;
		total: number;
		done: number;
		overdue: number;
		missing: number;
	}>;
	blockers: TaskExecutionLog[];
}

export interface WeeklyReviewResult {
	periodStart: string;
	periodEnd: string;
	stats: {
		completedOnce: number;
		dailyCheckins: number;
		activePlans: number;
		blockersLogged: number;
	};
	highlights: string[];
	blockerInsights: string[];
	nextWeekFocus: string[];
	summary: string;
	degraded: boolean;
	aiGenerated: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const memoryExecutionLogs = new Map<string, TaskExecutionLog[]>();

function hasPostgres(): boolean {
	return Boolean(getDatabaseUrl());
}

function normalizePgUserId(userId: string): string | null {
	if (userId === 'local') return LOCAL_USER_ID;
	return UUID_RE.test(userId) ? userId : null;
}

function daysBetween(fromDay: string, toDay: string): number {
	const a = Date.parse(`${fromDay}T00:00:00Z`);
	const b = Date.parse(`${toDay}T00:00:00Z`);
	return Math.round((b - a) / 86_400_000);
}

export async function recordTaskBlocker(
	repo: TodoRepo,
	userId: string,
	taskId: string,
	input: { reasonCode: BlockerReasonCode; note?: string; saveMemory?: boolean },
): Promise<TaskExecutionLog> {
	if (!BLOCKER_REASON_CODES.includes(input.reasonCode)) {
		throw Object.assign(
			new Error(`reasonCode 必须是 ${BLOCKER_REASON_CODES.join(' / ')} 之一`),
			{ status: 400 },
		);
	}
	const note = typeof input.note === 'string' ? input.note.trim() : undefined;
	if (note && note.length > 300) {
		throw Object.assign(new Error('note 不能超过 300 字'), { status: 400 });
	}
	const tasks = await repo.listTasks(userId);
	const target = tasks.find((t) => t.id === taskId);
	if (!target) {
		throw Object.assign(new Error(`task not found: ${taskId}`), { status: 404 });
	}

	const id = randomUUID();
	const day = todayBeijing();
	const createdAt = new Date().toISOString();
	const entry: TaskExecutionLog = {
		id,
		taskId,
		reasonCode: input.reasonCode,
		...(note ? { note } : {}),
		day,
		createdAt,
	};

	const pgUid = normalizePgUserId(userId);
	if (hasPostgres() && pgUid && UUID_RE.test(taskId)) {
		await withRetry(
			(sql) => sql`
			INSERT INTO task_execution_logs (id, task_id, user_id, reason_code, note, day)
			VALUES (${id}::uuid, ${taskId}::uuid, ${pgUid}::uuid, ${input.reasonCode}, ${note ?? null}, ${day})`,
		);
	} else {
		const list = memoryExecutionLogs.get(userId) ?? [];
		list.unshift(entry);
		memoryExecutionLogs.set(userId, list.slice(0, 200));
	}

	if (input.saveMemory !== false && pgUid && hasPostgres()) {
		const reasonLabel = BLOCKER_LABELS[input.reasonCode];
		const memText = note
			? `任务「${target.title}」在 ${day} 因「${reasonLabel}」延期：${note}`
			: `任务「${target.title}」在 ${day} 遇到阻塞：${reasonLabel}`;
		await consolidateEpisodicMemory({
			userId: pgUid,
			kind: 'observation',
			content: memText,
			confidence: 0.85,
		});
	}

	return entry;
}

export async function listTaskBlockers(
	userId: string,
	taskId?: string,
): Promise<TaskExecutionLog[]> {
	if (taskId !== undefined && !UUID_RE.test(taskId)) {
		const mem = memoryExecutionLogs.get(userId) ?? [];
		return mem.filter((item) => item.taskId === taskId);
	}
	const pgUid = normalizePgUserId(userId);
	if (hasPostgres() && pgUid) {
		try {
			const rows = (await withRetry((sql) =>
				taskId
					? sql`
						SELECT id, task_id, reason_code, note, day, created_at
						FROM task_execution_logs
						WHERE user_id = ${pgUid}::uuid AND task_id = ${taskId}::uuid
						ORDER BY created_at DESC LIMIT 50`
					: sql`
						SELECT id, task_id, reason_code, note, day, created_at
						FROM task_execution_logs
						WHERE user_id = ${pgUid}::uuid
						ORDER BY created_at DESC LIMIT 50`,
			)) as Array<Record<string, unknown>>;
			return rows.map((r) => ({
				id: r.id as string,
				taskId: r.task_id as string,
				reasonCode: r.reason_code as BlockerReasonCode,
				...(typeof r.note === 'string' && r.note ? { note: r.note } : {}),
				day: r.day as string,
				createdAt: new Date(r.created_at as string).toISOString(),
			}));
		} catch {
			// Fall back to in-memory store if unmigrated
		}
	}
	const list = memoryExecutionLogs.get(userId) ?? [];
	return taskId ? list.filter((item) => item.taskId === taskId) : [...list];
}

function deterministicScoreTask(
	task: Task,
	today: string,
	activePlanTaskIds: Set<string>,
	blockedTaskIds: Set<string>,
): { score: number; reason: string; nextStep: string } {
	let score = 0;
	const reasons: string[] = [];

	if (task.dueDate && task.dueDate < today) {
		score += 55;
		reasons.push(`已逾期（原定 ${task.dueDate}）`);
	} else if (task.dueDate === today) {
		score += 42;
		reasons.push('今日截止');
	}
	if (activePlanTaskIds.has(task.id)) {
		score += 24;
		reasons.push('属于当前目标计划关键路径');
	}
	if (task.priority === 'high') {
		score += 22;
		reasons.push('高优先级');
	} else if (task.priority === 'medium') {
		score += 10;
	}
	if (task.recurrence === 'daily' && !task.doneToday) {
		score += 14;
		reasons.push('今日习惯待打卡');
	}
	if (blockedTaskIds.has(task.id)) {
		score += 5;
		reasons.push('近期曾记录卡点，建议拆小步');
	}

	const reason = reasons.length > 0 ? reasons.join(' · ') : '当前可推进的待办事项';
	const nextStep = blockedTaskIds.has(task.id)
		? `先花 10 分钟梳理「${task.title.slice(0, 18)}」的最小可执行第一步`
		: `立即投入 25 分钟推进「${task.title.slice(0, 20)}」`;
	return { score, reason, nextStep };
}

export async function buildTodayFocus(
	repo: TodoRepo,
	userId: string,
	opts: { model?: string } = {},
): Promise<TodayFocusResult> {
	const today = todayBeijing();
	const [allTasks, blockers] = await Promise.all([
		repo.listTasks(userId),
		listTaskBlockers(userId),
	]);
	const openTasks = allTasks.filter((t) => !t.completed);
	if (openTasks.length === 0) {
		return {
			today,
			items: [],
			summary: '今日暂无未完成待办，可以休息或规划一个新目标。',
			degraded: false,
			aiGenerated: false,
		};
	}

	const activePlanTaskIds = new Set<string>();
	const pgUid = normalizePgUserId(userId);
	if (hasPostgres() && pgUid) {
		try {
			const plans = await new PlanRepo().list(pgUid);
			for (const p of plans) {
				if (p.status === 'completed' || p.status === 'executing') {
					for (const item of p.approved ?? []) activePlanTaskIds.add(item.taskId);
				}
			}
		} catch {
			// Ignore if plan tables unavailable
		}
	}

	const blockedIds = new Set(blockers.map((b) => b.taskId));
	const scored = openTasks
		.map((task) => {
			const meta = deterministicScoreTask(task, today, activePlanTaskIds, blockedIds);
			return { task, ...meta };
		})
		.sort((a, b) => b.score - a.score)
		.slice(0, 3);

	const fallbackResult: TodayFocusResult = {
		today,
		items: scored.map(({ task, reason, nextStep }) => ({
			taskId: task.id,
			title: task.title,
			priority: task.priority,
			reason,
			nextStep,
		})),
		summary: `已为你筛选出今天最值得先做的 ${scored.length} 件事，专注完成这几项就能稳步推进。`,
		degraded: true,
		aiGenerated: false,
	};

	try {
		const auth = await authorizeAiCall(repo, userId, 'today_focus');
		const model = opts.model ?? getDefaultTextModel();
		const started = Date.now();
		const candidatePayload = scored.map(({ task, reason }) => ({
			taskId: task.id,
			title: task.title,
			priority: task.priority,
			dueDate: task.dueDate ?? null,
			hint: reason,
		}));
		const promptStr =
			`今天是 ${today}。请基于以下候选任务选出最多 3 个今天最应该做的事项，只返回 JSON 对象 ` +
			`{"summary":"一句话鼓励","items":[{"taskId":"必须原样匹配","reason":"推荐理由","nextStep":"10分钟可开始的动作"}]}。\n` +
			`候选：${JSON.stringify(candidatePayload)}`;
		let raw = '';
		try {
			raw = await chatJSON(auth.apiKey, [{ role: 'user', content: promptStr }], { model });
			await recordAiUsage({
				userId,
				feature: 'today_focus',
				model,
				usedSharedKey: auth.usedSharedKey,
				reservationId: auth.reservationId,
				tokensIn: Math.max(1, Math.ceil(promptStr.length / 2)),
				tokensOut: Math.max(1, Math.ceil(raw.length / 2)),
				latencyMs: Date.now() - started,
				status: 'ok',
			});
		} catch (err) {
			await recordAiUsage({
				userId,
				feature: 'today_focus',
				model,
				usedSharedKey: auth.usedSharedKey,
				reservationId: auth.reservationId,
				latencyMs: Date.now() - started,
				status: 'failed',
				errorCode: (err as { code?: string })?.code,
			}).catch(() => undefined);
			throw err;
		}

		const parsed = extractJSON(raw);
		const byId = new Map(openTasks.map((t) => [t.id, t]));
		const aiItems: TodayFocusItem[] = [];
		if (Array.isArray(parsed?.items)) {
			for (const entry of parsed.items) {
				if (!entry || typeof entry !== 'object') continue;
				const rec = entry as Record<string, unknown>;
				const tid = typeof rec.taskId === 'string' ? rec.taskId : '';
				const task = byId.get(tid);
				if (!task || aiItems.some((x) => x.taskId === tid)) continue;
				aiItems.push({
					taskId: task.id,
					title: task.title,
					priority: task.priority,
					reason:
						typeof rec.reason === 'string' && rec.reason.trim()
							? rec.reason.trim()
							: '核心待办',
					nextStep:
						typeof rec.nextStep === 'string' && rec.nextStep.trim()
							? rec.nextStep.trim()
							: `开始推进「${task.title.slice(0, 18)}」`,
				});
				if (aiItems.length >= 3) break;
			}
		}
		if (aiItems.length === 0) return fallbackResult;
		return {
			today,
			items: aiItems,
			summary:
				typeof parsed?.summary === 'string' && parsed.summary.trim()
					? parsed.summary.trim()
					: fallbackResult.summary,
			degraded: false,
			aiGenerated: true,
		};
	} catch {
		return fallbackResult;
	}
}

export async function diagnosePlanRun(
	repo: TodoRepo,
	userId: string,
	runId: string,
): Promise<PlanDiagnosis> {
	if (!UUID_RE.test(runId)) {
		throw Object.assign(new Error('计划不存在'), { status: 404 });
	}
	const pgUid = normalizePgUserId(userId) ?? userId;
	const planRepo = new PlanRepo();
	const run = await planRepo.get(pgUid, runId);
	if (!run) {
		throw Object.assign(new Error('计划不存在'), { status: 404 });
	}
	const view = await planRepo.view(run);
	const today = todayBeijing();
	const [tasks, blockers] = await Promise.all([repo.listTasks(userId), listTaskBlockers(userId)]);
	const taskById = new Map(tasks.map((t) => [t.id, t]));
	const planTaskIds = new Set(view.progress.map((p) => p.taskId));
	const relatedBlockers = blockers.filter((b) => planTaskIds.has(b.taskId));

	let completedItems = 0;
	let missingItems = 0;
	let overdueItems = 0;
	const phaseMap = new Map<
		string,
		{
			phaseId: string | null;
			title: string;
			total: number;
			done: number;
			overdue: number;
			missing: number;
		}
	>();

	for (const item of view.approved ?? []) {
		const p = view.progress.find((entry) => entry.itemId === item.id);
		const task = taskById.get(item.taskId);
		const isDone = p?.completed === true || task?.completed === true;
		const isMissing = p?.missing === true;
		const isOverdue = !isDone && !isMissing && Boolean(task?.dueDate && task.dueDate < today);

		if (isDone) completedItems += 1;
		if (isMissing) missingItems += 1;
		if (isOverdue) overdueItems += 1;

		const key = item.phaseId ?? 'legacy';
		const phase = phaseMap.get(key) ?? {
			phaseId: item.phaseId ?? null,
			title: item.phaseTitle ?? '任务',
			total: 0,
			done: 0,
			overdue: 0,
			missing: 0,
		};
		phase.total += 1;
		if (isDone) phase.done += 1;
		if (isOverdue) phase.overdue += 1;
		if (isMissing) phase.missing += 1;
		phaseMap.set(key, phase);
	}

	const totalItems = view.approved?.length ?? view.draft?.length ?? 0;
	const completionRate = totalItems > 0 ? Number((completedItems / totalItems).toFixed(4)) : 0;
	const daysRemaining = view.targetDate ? daysBetween(today, view.targetDate) : null;

	let riskLevel: PlanDiagnosis['riskLevel'] = 'on_track';
	if (overdueItems > 0 || (daysRemaining !== null && daysRemaining < 0 && completionRate < 1)) {
		riskLevel = 'delayed';
	} else if (
		(daysRemaining !== null && daysRemaining <= 3 && completionRate < 0.7) ||
		relatedBlockers.length >= 2
	) {
		riskLevel = 'at_risk';
	}

	return {
		runId: view.runId,
		kind: view.kind,
		status: view.status,
		targetDate: view.targetDate,
		daysRemaining,
		totalItems,
		completedItems,
		missingItems,
		overdueItems,
		completionRate,
		riskLevel,
		phases: [...phaseMap.values()],
		blockers: relatedBlockers,
	};
}

export async function replanRemainingPlan(
	repo: TodoRepo,
	userId: string,
	runId: string,
	input: { newRunId: string; reason?: string; targetDate?: string; model?: string },
): Promise<PlanView> {
	if (!UUID_RE.test(runId) || !UUID_RE.test(input.newRunId)) {
		throw Object.assign(new Error('runId 必须是合法 UUID'), { status: 400 });
	}
	const pgUid = normalizePgUserId(userId) ?? userId;
	const planRepo = new PlanRepo();
	const run = await planRepo.get(pgUid, runId);
	if (!run) {
		throw Object.assign(new Error('原计划不存在'), { status: 404 });
	}
	const diagnosis = await diagnosePlanRun(repo, userId, runId);
	const view = await planRepo.view(run);
	const completedIds = new Set(view.progress.filter((p) => p.completed).map((p) => p.itemId));
	const remainingTitles = (view.approved ?? view.draft ?? [])
		.filter((item) => !completedIds.has(item.id))
		.map((item) => item.title)
		.slice(0, 12);

	const blockerSummary = diagnosis.blockers
		.slice(0, 5)
		.map((b) => `${BLOCKER_LABELS[b.reasonCode]}${b.note ? `(${b.note})` : ''}`)
		.join('；');

	const replanGoal = [
		`[动态重排原目标] ${run.goal}`,
		`已完成 ${diagnosis.completedItems}/${diagnosis.totalItems} 项（请跳过已完成事项，勿重复创建）。`,
		remainingTitles.length ? `待调整剩余事项：${remainingTitles.join('、')}` : '',
		input.reason ? `用户调整说明：${input.reason}` : '',
		blockerSummary ? `近期阻塞原因：${blockerSummary}` : '',
	]
		.filter(Boolean)
		.join(' ');

	const service = new PlanService(repo, planRepo);
	return service.start(pgUid, {
		runId: input.newRunId,
		kind: 'goal',
		goal: replanGoal.slice(0, 1900),
		...(input.targetDate
			? { targetDate: input.targetDate }
			: run.targetDate && run.targetDate >= todayBeijing()
				? { targetDate: run.targetDate }
				: {}),
		...(run.sessionId ? { sessionId: run.sessionId } : {}),
		...(input.model ? { model: input.model } : {}),
	});
}

export async function buildWeeklyReview(
	repo: TodoRepo,
	userId: string,
	opts: { model?: string; saveMemory?: boolean } = {},
): Promise<WeeklyReviewResult> {
	const periodEnd = todayBeijing();
	const periodStart = todayBeijing(Date.now() - 6 * 24 * 60 * 60 * 1000);
	const [tasks, blockers, dailyCheckins] = await Promise.all([
		repo.listTasks(userId),
		listTaskBlockers(userId),
		repo.countRecentCompletions(userId, periodStart),
	]);

	const completedOnce = tasks.filter((t) => {
		if (t.recurrence === 'daily' || !t.completed) return false;
		const parsed = Date.parse(t.updatedAt);
		const day = Number.isFinite(parsed) ? todayBeijing(parsed) : t.updatedAt.slice(0, 10);
		return day >= periodStart;
	}).length;
	const recentBlockers = blockers.filter((b) => b.day >= periodStart);

	let activePlans = 0;
	const pgUid = normalizePgUserId(userId);
	if (hasPostgres() && pgUid) {
		try {
			const plans = await new PlanRepo().list(pgUid);
			activePlans = plans.filter(
				(p) => p.status === 'completed' || p.status === 'executing',
			).length;
		} catch {
			activePlans = 0;
		}
	}

	const reasonCounts = new Map<BlockerReasonCode, number>();
	for (const b of recentBlockers) {
		reasonCounts.set(b.reasonCode, (reasonCounts.get(b.reasonCode) ?? 0) + 1);
	}
	const topReasons = [...reasonCounts.entries()]
		.sort((a, b) => b[1] - a[1])
		.map(([code, n]) => `${BLOCKER_LABELS[code]}（${n} 次）`);

	const fallback: WeeklyReviewResult = {
		periodStart,
		periodEnd,
		stats: {
			completedOnce,
			dailyCheckins,
			activePlans,
			blockersLogged: recentBlockers.length,
		},
		highlights: [
			`近 7 天完成一次性待办 ${completedOnce} 项，累计近 7 日活跃打卡 ${dailyCheckins} 项`,
			activePlans > 0
				? `正在推进 ${activePlans} 个目标规划`
				: '可尝试发起一个目标规划拆解长期任务',
		],
		blockerInsights:
			topReasons.length > 0
				? topReasons
				: ['本周暂无记录的阻塞卡点，若遇拖延可顺手记一下原因以便诊断'],
		nextWeekFocus: [
			'每天先用「今日三件事」锁定高价值任务，减少精力分散',
			topReasons.length > 0
				? '针对高频阻塞原因把大任务拆成 20~30 分钟的最小下一步'
				: '保持节奏，及时勾选每日习惯与阶段任务',
		],
		summary: `过去 7 天（${periodStart} ~ ${periodEnd}）共推进 ${completedOnce + dailyCheckins} 项任务记录，继续保持！`,
		degraded: true,
		aiGenerated: false,
	};

	let finalReview = fallback;
	try {
		const auth = await authorizeAiCall(repo, userId, 'weekly_review');
		const model = opts.model ?? getDefaultTextModel();
		const started = Date.now();
		const promptStr =
			`请基于以下真实统计为用户写一份简明周复盘，只返回 JSON 对象 ` +
			`{"summary":"总结","highlights":["亮点1"],"blockerInsights":["阻塞归因1"],"nextWeekFocus":["下周建议1"]}。\n` +
			`数据：${JSON.stringify({ periodStart, periodEnd, stats: fallback.stats, topReasons })}`;
		let raw = '';
		try {
			raw = await chatJSON(auth.apiKey, [{ role: 'user', content: promptStr }], { model });
			await recordAiUsage({
				userId,
				feature: 'weekly_review',
				model,
				usedSharedKey: auth.usedSharedKey,
				reservationId: auth.reservationId,
				tokensIn: Math.max(1, Math.ceil(promptStr.length / 2)),
				tokensOut: Math.max(1, Math.ceil(raw.length / 2)),
				latencyMs: Date.now() - started,
				status: 'ok',
			});
		} catch (err) {
			await recordAiUsage({
				userId,
				feature: 'weekly_review',
				model,
				usedSharedKey: auth.usedSharedKey,
				reservationId: auth.reservationId,
				latencyMs: Date.now() - started,
				status: 'failed',
				errorCode: (err as { code?: string })?.code,
			}).catch(() => undefined);
			throw err;
		}

		const parsed = extractJSON(raw);
		if (parsed && typeof parsed.summary === 'string' && parsed.summary.trim()) {
			finalReview = {
				...fallback,
				summary: parsed.summary.trim(),
				highlights: Array.isArray(parsed.highlights)
					? parsed.highlights
							.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
							.slice(0, 4)
					: fallback.highlights,
				blockerInsights: Array.isArray(parsed.blockerInsights)
					? parsed.blockerInsights
							.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
							.slice(0, 4)
					: fallback.blockerInsights,
				nextWeekFocus: Array.isArray(parsed.nextWeekFocus)
					? parsed.nextWeekFocus
							.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
							.slice(0, 3)
					: fallback.nextWeekFocus,
				degraded: false,
				aiGenerated: true,
			};
		}
	} catch {
		finalReview = fallback;
	}

	if (opts.saveMemory && pgUid && hasPostgres()) {
		await consolidateEpisodicMemory({
			userId: pgUid,
			kind: 'recap',
			content: `${periodStart}~${periodEnd} 周复盘：${finalReview.summary}`,
			confidence: 0.9,
		});
	}

	return finalReview;
}

export function clearMemoryExecutionLogsForTests(userId?: string): void {
	if (userId) memoryExecutionLogs.delete(userId);
	else memoryExecutionLogs.clear();
}
