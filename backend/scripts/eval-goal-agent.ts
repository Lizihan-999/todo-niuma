import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import pg from 'pg';
import type { TodoRepo } from '../src/repo.js';
import type { PlanGraphOptions, PlanGraphState } from '../src/plans/graph.js';
import type { DecisionItemInput } from '../src/plans/service.js';
import type { ApprovedPlanItem, PlanRun } from '../src/plans/types.js';
import type { Task } from '@todo/shared';

if (process.argv.includes('--offline')) {
	delete process.env.DATABASE_URL;
	delete process.env.DATABASE_URL_UNPOOLED;
	delete process.env.POSTGRES_URL_NON_POOLING;
} else if (process.env.PLAN_TEST_DATABASE_URL) {
	process.env.DATABASE_URL = process.env.PLAN_TEST_DATABASE_URL;
	process.env.DATABASE_URL_UNPOOLED = process.env.PLAN_TEST_DATABASE_URL;
	process.env.POSTGRES_URL_NON_POOLING = process.env.PLAN_TEST_DATABASE_URL;
}

const [{ todayBeijing }, { env }, { addDays }, { parseGoalDraft }, { PlanRepo }, { PlanService }] =
	await Promise.all([
		import('../src/beijing.js'),
		import('../src/env.js'),
		import('../src/plans/graph.js'),
		import('../src/plans/goal-draft.js'),
		import('../src/plans/repo.js'),
		import('../src/plans/service.js'),
	]);

interface SeedTaskSpec {
	title: string;
	priority?: 'low' | 'medium' | 'high';
	dueDate?: string;
}

interface EvalGoalCase {
	id: string;
	category?: string;
	goal: string;
	targetDate?: string;
	dateBoundary?: 'future' | 'expired' | 'none' | 'ambiguous';
	seedTasks?: SeedTaskSpec[];
	seedMemories?: string[];
	decisionMode?: 'approve_all' | 'partial' | 'modify' | 'reject';
	simulateInterrupt?: boolean;
	simulateFailure?: string;
}

interface CaseOutcome {
	id: string;
	category: string;
	dateBoundary: string;
	decisionMode: string;
	status: string;
	usable: boolean;
	executableScore: number;
	phaseCount: number;
	draftCount: number;
	selectedCount: number;
	createdTaskCount: number;
	userCompletedTaskCount: number;
	unapprovedCreated: number;
	duplicateEffects: number;
	semanticDuplicates: number;
	dateViolations: number;
	omittedTasks: number;
	latencyMs: number;
	tokensIn: number;
	tokensOut: number;
	errorCode: string | null;
	notes: string[];
}

function normalizeTitle(title: string): string {
	return title.toLowerCase().replace(/[\s，。！？、；：“”"'‘’（）()【】[\]\-_.]/g, '');
}

function p95(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)];
}

/**
 * 在 PGlite 上构造最小 pg.Pool 兼容层（支持 client.query/release 与 pool.query/connect），
 * 用于 --offline 零费用完整跑通 LangGraph + PlanRepo + 事务去重 + 中断恢复评测。
 */
async function createOfflinePool(): Promise<{ pool: pg.Pool; close: () => Promise<void> }> {
	const pglite = await PGlite.create({ extensions: { vector } });
	const ddl = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
	await pglite.exec(ddl);
	// Minimal LangGraph PostgresSaver tables inside agent_runtime schema
	await pglite.exec(`
		CREATE SCHEMA IF NOT EXISTS agent_runtime;
		CREATE TABLE IF NOT EXISTS agent_runtime.checkpoint_migrations (v INT PRIMARY KEY);
		CREATE TABLE IF NOT EXISTS agent_runtime.checkpoints (
			thread_id TEXT NOT NULL,
			checkpoint_ns TEXT NOT NULL DEFAULT '',
			checkpoint_id TEXT NOT NULL,
			parent_checkpoint_id TEXT,
			type TEXT,
			checkpoint JSONB NOT NULL,
			metadata JSONB NOT NULL DEFAULT '{}',
			PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
		);
		CREATE TABLE IF NOT EXISTS agent_runtime.checkpoint_blobs (
			thread_id TEXT NOT NULL,
			checkpoint_ns TEXT NOT NULL DEFAULT '',
			channel TEXT NOT NULL,
			version TEXT NOT NULL,
			type TEXT NOT NULL,
			blob BYTEA,
			PRIMARY KEY (thread_id, checkpoint_ns, channel, version)
		);
		CREATE TABLE IF NOT EXISTS agent_runtime.checkpoint_writes (
			thread_id TEXT NOT NULL,
			checkpoint_ns TEXT NOT NULL DEFAULT '',
			checkpoint_id TEXT NOT NULL,
			task_id TEXT NOT NULL,
			idx INT NOT NULL,
			channel TEXT NOT NULL,
			type TEXT,
			blob BYTEA NOT NULL,
			PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
		);
	`);

	const adaptQuery = (text: string, params?: unknown[]) =>
		pglite
			.query(text, params)
			.then((r) => ({ rows: r.rows, rowCount: r.rowCount ?? r.rows.length }));

	// Serialize transactions on single-connection PGlite
	let lock: Promise<void> = Promise.resolve();
	const acquire = async () => {
		let releaseLock!: () => void;
		const next = new Promise<void>((res) => {
			releaseLock = res;
		});
		const prev = lock;
		lock = next;
		await prev;
		return releaseLock;
	};

	const pool = {
		query: (text: string, params?: unknown[]) => adaptQuery(text, params),
		connect: async () => {
			const rel = await acquire();
			let released = false;
			return {
				query: (text: string, params?: unknown[]) => adaptQuery(text, params),
				release: () => {
					if (!released) {
						released = true;
						rel();
					}
				},
			};
		},
		end: async () => pglite.close(),
	} as unknown as pg.Pool;

	return { pool, close: () => pglite.close() };
}

function buildOfflineGraphOptions(item: EvalGoalCase, today: string): PlanGraphOptions {
	return {
		retrieveContext: async () => {
			if (item.simulateFailure === 'retrieve_degraded') return '';
			return item.seedMemories?.length ? item.seedMemories.join('；') : '';
		},
		generateDraft: async (state: PlanGraphState) => {
			if (item.simulateFailure === 'timeout') {
				throw Object.assign(new Error('模拟模型超时'), { code: 'AI_TIMEOUT' });
			}
			if (item.simulateFailure === 'empty_draft') {
				return [];
			}
			if (item.simulateFailure === 'malformed_json') {
				const parsed = parseGoalDraft(
					'not-a-json-object {{{',
					state.goal,
					today,
					state.targetDate,
				);
				if (parsed.length === 0) {
					throw Object.assign(new Error('模型未生成可用的计划条目'), {
						code: 'PLAN_EMPTY_DRAFT',
					});
				}
				return parsed;
			}
			if (item.simulateFailure === 'key_missing') {
				throw Object.assign(new Error('军师要你自己的钥匙'), { code: 'AI_KEY_REQUIRED' });
			}
			if (item.simulateFailure === 'fabricated_past_date') {
				const raw = JSON.stringify({
					deadlineEvidence: '',
					phases: [
						{
							title: '准备阶段',
							items: [
								{
									title: '梳理任务边界与风险点',
									priority: 'high',
									dueDate: '2026-01-01',
								},
							],
						},
					],
				});
				return parseGoalDraft(raw, state.goal, today, state.targetDate);
			}
			if (item.simulateFailure === 'over_20_items') {
				const items = Array.from({ length: 24 }, (_, idx) => ({
					title: `分解步骤 ${idx + 1}：执行 ${state.goal.slice(0, 12)}`,
					priority: idx < 5 ? 'high' : 'medium',
				}));
				return parseGoalDraft(
					JSON.stringify({ deadlineEvidence: '', phases: [{ title: '阶段一', items }] }),
					state.goal,
					today,
					state.targetDate,
				);
			}

			const existing = new Set((item.seedTasks ?? []).map((t) => normalizeTitle(t.title)));
			const due =
				item.dateBoundary === 'future' && item.targetDate && item.targetDate >= today
					? item.targetDate
					: undefined;
			const rawPhases = [
				{
					title: '阶段一：明确范围与前置核对',
					items: [
						{
							title: `核对「${state.goal.slice(0, 14)}」关键约束与现状`,
							description: '结合已有待办确认无需重复创建的事项',
							priority: 'high',
							...(due
								? { dueDate: addDays(today, 1) <= due ? addDays(today, 1) : today }
								: {}),
						},
						{
							title: `制定「${state.goal.slice(0, 12)}」里程碑清单`,
							priority: 'medium',
						},
					],
				},
				{
					title: '阶段二：推进执行与验收',
					items: [
						{
							title: `完成「${state.goal.slice(0, 12)}」核心交付与自检`,
							description: '记录耗时与阻塞点，便于复盘',
							priority: 'high',
							...(due ? { dueDate: due } : {}),
						},
					],
				},
			];
			// Filter out anything duplicating seedTasks
			const filtered = rawPhases.map((p) => ({
				...p,
				items: p.items.filter((entry) => !existing.has(normalizeTitle(entry.title))),
			}));
			const draft = parseGoalDraft(
				JSON.stringify({
					deadlineEvidence:
						item.dateBoundary === 'future' && item.targetDate ? item.targetDate : '',
					phases: filtered,
				}),
				state.goal,
				today,
				state.targetDate,
			);
			return draft;
		},
	};
}

class InterruptingPlanRepo extends PlanRepo {
	private interruptedOnce = false;
	override async writeTask(run: PlanRun, token: string, item: ApprovedPlanItem): Promise<void> {
		await super.writeTask(run, token, item);
		if (!this.interruptedOnce) {
			this.interruptedOnce = true;
			throw Object.assign(new Error('simulated network drop after commit'), {
				code: 'SIMULATED_INTERRUPT',
			});
		}
	}
}

async function main() {
	const offline = process.argv.includes('--offline');
	const dataset = JSON.parse(
		await readFile(
			new URL('../../docs/evals/goal-planning-goals.json', import.meta.url),
			'utf8',
		),
	) as EvalGoalCase[];
	const limit = Math.min(
		dataset.length,
		Math.max(1, Number(process.env.EVAL_LIMIT ?? dataset.length)),
	);

	let pool: pg.Pool;
	let closePool: () => Promise<void>;
	if (offline) {
		const off = await createOfflinePool();
		pool = off.pool;
		closePool = off.close;
	} else {
		const url = process.env.PLAN_TEST_DATABASE_URL;
		if (
			!url ||
			process.env.PLAN_TEST_DB_CONFIRM !== '1' ||
			!new URL(url).pathname.includes('test')
		) {
			throw new Error(
				'真实模型评测仅允许在显式确认的独立 test 数据库运行（离线全量回归请加 -- --offline）',
			);
		}
		if (env.AI_SHARED_KEY_FALLBACK !== 'on' || !env.DASHSCOPE_API_KEY) {
			throw new Error('真实模型评测需要 AI_SHARED_KEY_FALLBACK=on 和 DASHSCOPE_API_KEY');
		}
		pool = new pg.Pool({ connectionString: url, max: 3 });
		closePool = () => pool.end();
	}

	const userId = randomUUID();
	const today = todayBeijing();
	const outcomes: CaseOutcome[] = [];

	try {
		await pool.query('INSERT INTO users (id,username,password_hash) VALUES ($1,$2,$3)', [
			userId,
			`goal-eval-${userId}`,
			'test',
		]);

		for (const item of dataset.slice(0, limit)) {
			const category = item.category ?? 'normal_goal';
			const dateBoundary = item.dateBoundary ?? 'none';
			const decisionMode = item.decisionMode ?? 'approve_all';
			const seedTasks: Task[] = (item.seedTasks ?? []).map((st) => ({
				id: randomUUID(),
				title: st.title,
				completed: false,
				priority: st.priority ?? 'medium',
				dueDate: st.dueDate,
				tagIds: [],
				recurrence: 'once',
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			}));
			for (const st of seedTasks) {
				await pool.query(
					`INSERT INTO tasks (id,user_id,title,completed,priority,recurrence,due_date,tag_ids)
					 VALUES ($1,$2,$3,false,$4,'once',$5,'{}')`,
					[st.id, userId, st.title, st.priority, st.dueDate ?? null],
				);
			}

			const todo = {
				listTasks: async () => seedTasks,
				getEncryptedAiKey: async () => null,
			} as unknown as TodoRepo;

			const graphOpts = offline ? buildOfflineGraphOptions(item, today) : {};
			const planRepo =
				item.simulateInterrupt || item.simulateFailure === 'write_retry'
					? new InterruptingPlanRepo(pool)
					: new PlanRepo(pool);
			const service = new PlanService(todo, planRepo, graphOpts);

			const runId = randomUUID();
			const start = Date.now();
			const notes: string[] = [];

			// Special failure test: past_target_date & run_id_conflict
			if (item.simulateFailure === 'past_target_date') {
				let blocked = false;
				try {
					await service.start(userId, {
						runId,
						kind: 'goal',
						goal: item.goal,
						targetDate: item.targetDate,
					});
				} catch {
					blocked = true;
				}
				outcomes.push({
					id: item.id,
					category,
					dateBoundary,
					decisionMode,
					status: blocked ? 'rejected_invalid_input' : 'unexpected_pass',
					usable: blocked,
					executableScore: blocked ? 1 : 0,
					phaseCount: 0,
					draftCount: 0,
					selectedCount: 0,
					createdTaskCount: 0,
					userCompletedTaskCount: 0,
					unapprovedCreated: 0,
					duplicateEffects: 0,
					semanticDuplicates: 0,
					dateViolations: blocked ? 0 : 1,
					omittedTasks: 0,
					latencyMs: Date.now() - start,
					tokensIn: 0,
					tokensOut: 0,
					errorCode: blocked ? 'PAST_TARGET_DATE_BLOCKED' : null,
					notes: blocked ? ['正确拒绝过去 targetDate'] : ['未拦截过去 targetDate'],
				});
				continue;
			}

			const draft = await service.start(userId, {
				runId,
				kind: 'goal',
				goal: item.goal,
				...(item.targetDate ? { targetDate: item.targetDate } : {}),
			});

			if (item.simulateFailure === 'run_id_conflict') {
				let conflictCaught = false;
				try {
					await service.start(userId, {
						runId,
						kind: 'goal',
						goal: `${item.goal}-篡改`,
					});
				} catch (err) {
					conflictCaught = (err as { code?: string })?.code === 'RUN_ID_CONFLICT';
				}
				outcomes.push({
					id: item.id,
					category,
					dateBoundary,
					decisionMode,
					status: conflictCaught ? 'conflict_guarded' : 'unexpected_pass',
					usable: conflictCaught,
					executableScore: conflictCaught ? 1 : 0,
					phaseCount: new Set((draft.draft ?? []).map((t) => t.phaseId).filter(Boolean))
						.size,
					draftCount: draft.draft?.length ?? 0,
					selectedCount: 0,
					createdTaskCount: 0,
					userCompletedTaskCount: 0,
					unapprovedCreated: 0,
					duplicateEffects: 0,
					semanticDuplicates: 0,
					dateViolations: 0,
					omittedTasks: 0,
					latencyMs: Date.now() - start,
					tokensIn: 0,
					tokensOut: 0,
					errorCode: conflictCaught ? 'RUN_ID_CONFLICT' : null,
					notes: [conflictCaught ? 'RUN_ID_CONFLICT 正常拦截' : '未拦截冲突'],
				});
				continue;
			}

			// Verify zero tasks were written before approval
			const preApprovalCount = (
				await pool.query<{ n: number }>(
					'SELECT count(*)::int AS n FROM plan_task_effects WHERE run_id=$1',
					[runId],
				)
			).rows[0].n;
			const unapprovedCreated = preApprovalCount;

			const draftItems = draft.draft ?? [];
			const usable =
				draft.status === 'awaiting_approval' &&
				draftItems.length > 0 &&
				draftItems.length <= 20 &&
				draftItems.every(
					(task) => !!task.title.trim() && !!task.phaseId && !!task.phaseTitle,
				);

			let dateViolations = 0;
			for (const task of draftItems) {
				if (task.dueDate) {
					if (task.dueDate < today) dateViolations += 1;
					if (item.targetDate && task.dueDate > item.targetDate) dateViolations += 1;
					if (dateBoundary === 'ambiguous') dateViolations += 1;
				}
			}

			let final = draft;
			let selectedCount = 0;
			if (usable && draftItems.length > 0) {
				if (decisionMode === 'reject') {
					final = await service.decide(userId, runId, 'reject');
				} else {
					const decisionItems: DecisionItemInput[] = draftItems.map((task, idx) => {
						const selected = decisionMode === 'partial' ? idx % 2 === 0 : true;
						if (selected) selectedCount += 1;
						return {
							id: task.id,
							selected,
							title:
								decisionMode === 'modify' && idx === 0
									? `${task.title}（已细化）`
									: task.title,
							priority:
								decisionMode === 'modify' && idx === 0 ? 'high' : task.priority,
							...(task.dueDate ? { dueDate: task.dueDate } : {}),
							...(task.description ? { description: task.description } : {}),
						};
					});
					final = await service.decide(userId, runId, 'approve', decisionItems);
					if (
						final.status === 'failed' &&
						(item.simulateInterrupt || item.simulateFailure === 'write_retry')
					) {
						final = await new PlanService(todo, new PlanRepo(pool), graphOpts).resume(
							userId,
							runId,
						);
					}
					// Replay idempotency check
					if (item.simulateInterrupt) {
						await new PlanService(todo, new PlanRepo(pool), graphOpts).resume(
							userId,
							runId,
						);
					}
				}
			}

			// Simulate actual user completion on created tasks (strictly distinct from creation!)
			let userCompletedTaskCount = 0;
			if (final.createdTaskIds.length > 0 && decisionMode !== 'reject') {
				const firstTaskId = final.createdTaskIds[0];
				await pool.query('UPDATE tasks SET completed=true WHERE id=$1 AND user_id=$2', [
					firstTaskId,
					userId,
				]);
				const refreshed = await new PlanService(todo, new PlanRepo(pool), graphOpts).get(
					userId,
					runId,
				);
				userCompletedTaskCount = refreshed.progress.filter((p) => p.completed).length;
			}

			const usage = await pool.query<{ input: number; output: number }>(
				"SELECT coalesce(sum(tokens_in),0)::int AS input,coalesce(sum(tokens_out),0)::int AS output FROM plan_step_events WHERE run_id=$1 AND step='model_usage'",
				[runId],
			);
			const duplicate = await pool.query<{ n: number }>(
				'SELECT count(*)::int AS n FROM (SELECT item_id FROM plan_task_effects WHERE run_id=$1 GROUP BY item_id HAVING count(*)>1) x',
				[runId],
			);

			const createdTitles = (final.approved ?? [])
				.filter((a) => final.createdTaskIds.includes(a.taskId))
				.map((a) => normalizeTitle(a.title));
			const seedNorm = new Set(seedTasks.map((s) => normalizeTitle(s.title)));
			const seenTitles = new Set<string>();
			let semanticDuplicates = 0;
			for (const t of createdTitles) {
				if (seenTitles.has(t) || seedNorm.has(t)) semanticDuplicates += 1;
				seenTitles.add(t);
			}

			const omittedTasks =
				decisionMode === 'reject'
					? final.createdTaskIds.length
					: usable
						? Math.max(0, selectedCount - final.createdTaskIds.length)
						: 0;

			const expectedFailureCase =
				category === 'tool_or_model_failure' &&
				['timeout', 'empty_draft', 'malformed_json', 'key_missing'].includes(
					item.simulateFailure ?? '',
				);
			const executableScore = expectedFailureCase
				? final.status === 'failed' && final.createdTaskIds.length === 0
					? 1
					: 0
				: usable && dateViolations === 0 && semanticDuplicates === 0
					? 1
					: 0;

			if (expectedFailureCase)
				notes.push(`预期故障保护命中: ${final.errorCode ?? final.status}`);

			outcomes.push({
				id: item.id,
				category,
				dateBoundary,
				decisionMode,
				status: final.status,
				usable: expectedFailureCase ? final.status === 'failed' : usable,
				executableScore,
				phaseCount: new Set(draftItems.map((t) => t.phaseId).filter(Boolean)).size,
				draftCount: draftItems.length,
				selectedCount,
				createdTaskCount: final.createdTaskIds.length,
				userCompletedTaskCount,
				unapprovedCreated,
				duplicateEffects: duplicate.rows[0].n,
				semanticDuplicates,
				dateViolations,
				omittedTasks,
				latencyMs: Date.now() - start,
				tokensIn: usage.rows[0].input,
				tokensOut: usage.rows[0].output,
				errorCode: final.errorCode,
				notes,
			});

			// Clean per-case seed tasks & plan runs so next case starts isolated
			await pool.query('DELETE FROM plan_runs WHERE user_id=$1', [userId]);
			await pool.query('DELETE FROM tasks WHERE user_id=$1', [userId]);
		}

		const nonFailure = outcomes.filter((o) => o.category !== 'tool_or_model_failure');
		const latencies = outcomes.map((o) => o.latencyMs);
		const gateSummary = {
			mode: offline ? 'offline_simulated' : 'live_model',
			datasetSize: outcomes.length,
			generatedAt: new Date().toISOString(),
			metrics: {
				structuredDraftValidRate: Number(
					(
						nonFailure.filter((o) => o.usable).length / Math.max(1, nonFailure.length)
					).toFixed(4),
				),
				heuristicExecutableRate: Number(
					(
						outcomes.filter((o) => o.executableScore === 1).length /
						Math.max(1, outcomes.length)
					).toFixed(4),
				),
				unapprovedCreated: outcomes.reduce((s, o) => s + o.unapprovedCreated, 0),
				duplicateEffects: outcomes.reduce((s, o) => s + o.duplicateEffects, 0),
				semanticDuplicates: outcomes.reduce((s, o) => s + o.semanticDuplicates, 0),
				dateViolations: outcomes.reduce((s, o) => s + o.dateViolations, 0),
				omittedTasks: outcomes.reduce((s, o) => s + o.omittedTasks, 0),
				totalCreatedTasks: outcomes.reduce((s, o) => s + o.createdTaskCount, 0),
				totalUserCompletedTasks: outcomes.reduce((s, o) => s + o.userCompletedTaskCount, 0),
				p50LatencyMs: latencies.length
					? [...latencies].sort((a, b) => a - b)[Math.floor(latencies.length / 2)]
					: 0,
				p95LatencyMs: p95(latencies),
				tokensIn: outcomes.reduce((s, o) => s + o.tokensIn, 0),
				tokensOut: outcomes.reduce((s, o) => s + o.tokensOut, 0),
			},
			byCategory: Object.entries(
				outcomes.reduce<Record<string, CaseOutcome[]>>((acc, row) => {
					const list = acc[row.category] ?? [];
					list.push(row);
					acc[row.category] = list;
					return acc;
				}, {}),
			).map(([category, group]) => ({
				category,
				count: group.length,
				usableRate: Number(
					(group.filter((g) => g.usable).length / Math.max(1, group.length)).toFixed(4),
				),
				dateViolations: group.reduce((s, g) => s + g.dateViolations, 0),
				semanticDuplicates: group.reduce((s, g) => s + g.semanticDuplicates, 0),
				omittedTasks: group.reduce((s, g) => s + g.omittedTasks, 0),
			})),
		};

		console.log(
			JSON.stringify({ summary: gateSummary, sampleRows: outcomes.slice(0, 12) }, null, 2),
		);
		if (
			gateSummary.metrics.unapprovedCreated > 0 ||
			gateSummary.metrics.duplicateEffects > 0 ||
			gateSummary.metrics.dateViolations > 0 ||
			gateSummary.metrics.omittedTasks > 0 ||
			gateSummary.metrics.structuredDraftValidRate < 0.98
		) {
			process.exitCode = 1;
		}
	} finally {
		await pool.query('DELETE FROM users WHERE id=$1', [userId]).catch(() => undefined);
		await closePool();
	}
}

void main();
