import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import pg from 'pg';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import type { TodoRepo } from '../src/repo.js';
import { addDays, type PlanGraphOptions } from '../src/plans/graph.js';
import { PlanRepo } from '../src/plans/repo.js';
import { PlanService } from '../src/plans/service.js';
import type { ApprovedPlanItem, PlanRun } from '../src/plans/types.js';

const url = process.env.PLAN_TEST_DATABASE_URL;
test('weekly plan survives approval, lost response and retry without duplicate tasks', {
	skip: !url,
}, async () => {
	const pool = new pg.Pool({ connectionString: url, max: 4 });
	const userId = randomUUID();
	const runId = randomUUID();
	const todo = { listTasks: async () => [] } as unknown as TodoRepo;
	const options: PlanGraphOptions = {
		retrieveContext: async () => '',
		generateDraft: async (state) =>
			[0, 1].map((i) => ({
				id: randomUUID(),
				title: `测试步骤 ${i + 1}`,
				priority: 'medium' as const,
				dueDate: addDays(state.weekStart, i),
			})),
	};
	try {
		await pool.query('INSERT INTO users (id,username,password_hash) VALUES ($1,$2,$3)', [
			userId,
			`plan-test-${userId}`,
			'test',
		]);
		await new PostgresSaver(pool, undefined, { schema: 'agent_runtime' }).setup();
		const plans = new PlanRepo(pool);
		const first = new PlanService(todo, plans, options);
		const waiting = await first.start(userId, { runId, goal: '准备一周面试计划' });
		assert.equal(waiting.status, 'awaiting_approval');
		execFileSync(
			process.execPath,
			[
				'--import',
				'tsx',
				fileURLToPath(new URL('./helpers/read-checkpoint.ts', import.meta.url)),
				runId,
			],
			{ timeout: 15_000 },
		);
		assert.equal(waiting.createdTaskIds.length, 0);
		assert.equal(waiting.draft?.length, 2);
		const same = await first.start(userId, { runId, goal: '准备一周面试计划' });
		assert.equal(same.status, 'awaiting_approval');
		await assert.rejects(
			first.start(userId, { runId, goal: '另一项计划' }),
			(error: unknown) => (error as { code?: string }).code === 'RUN_ID_CONFLICT',
		);

		class LostResponseRepo extends PlanRepo {
			private lost = false;
			override async writeTask(
				run: PlanRun,
				token: string,
				item: ApprovedPlanItem,
			): Promise<void> {
				await super.writeTask(run, token, item);
				if (!this.lost) {
					this.lost = true;
					throw new Error('simulated response loss after commit');
				}
			}
		}
		const lossy = new PlanService(todo, new LostResponseRepo(pool), options);
		const items = (waiting.draft ?? []).map((item) => ({
			id: item.id,
			selected: true,
			title: `${item.title}（已编辑）`,
			priority: item.priority,
			dueDate: item.dueDate,
		}));
		await assert.rejects(
			first.decide(
				userId,
				runId,
				'approve',
				items.map((item, index) =>
					index === 0 ? { ...item, dueDate: '2099-01-01' } : item,
				),
			),
			/date|日期/i,
		);
		const failed = await lossy.decide(userId, runId, 'approve', items);
		assert.equal(failed.status, 'failed');
		assert.equal(failed.createdTaskIds.length, 1);
		const restarted = new PlanService(todo, new PlanRepo(pool), options);
		const done = await restarted.resume(userId, runId);
		assert.equal(done.status, 'completed');
		assert.equal(done.createdTaskIds.length, 2);
		const counted = await pool.query(
			'SELECT count(*)::int AS count FROM tasks WHERE user_id=$1',
			[userId],
		);
		assert.equal(counted.rows[0].count, 2);
		await assert.rejects(
			restarted.decide(userId, runId, 'approve', items),
			(error: unknown) => (error as { code?: string }).code === 'PLAN_ALREADY_DECIDED',
		);
		await assert.rejects(
			restarted.get(randomUUID(), runId),
			(error: unknown) => (error as { status?: number }).status === 404,
		);
		const interruptedId = randomUUID();
		await plans.create({
			runId: interruptedId,
			userId,
			goal: '检查执行权',
			model: 'qwen-plus',
			requestHash: 'lease-test',
			weekStart: done.weekStart,
		});
		const firstLease = await plans.claim(interruptedId, ['generating']);
		assert.ok(firstLease);
		assert.equal(await plans.claim(interruptedId, ['generating']), null);
		await assert.rejects(
			restarted.resume(userId, interruptedId),
			(error: unknown) => (error as { code?: string }).code === 'RUN_IN_PROGRESS',
		);
		await pool.query(
			"UPDATE plan_runs SET lease_expires_at=now()-interval '1 second' WHERE id=$1",
			[interruptedId],
		);
		const recovered = await restarted.resume(userId, interruptedId);
		assert.equal(recovered.status, 'awaiting_approval');
		const rejected = await restarted.decide(userId, interruptedId, 'reject');
		assert.equal(rejected.status, 'rejected');
	} finally {
		await pool.query('DELETE FROM users WHERE id=$1', [userId]);
		await pool.end();
	}
});

test('goal plan keeps optional dates, phases and actual task progress across service recreation', {
	skip: !url,
}, async () => {
	const pool = new pg.Pool({ connectionString: url, max: 4 });
	const userId = randomUUID();
	const runId = randomUUID();
	const todo = { listTasks: async () => [] } as unknown as TodoRepo;
	try {
		await pool.query('INSERT INTO users (id,username,password_hash) VALUES ($1,$2,$3)', [
			userId,
			`goal-test-${userId}`,
			'test',
		]);
		const plans = new PlanRepo(pool);
		const service = new PlanService(todo, plans, {
			retrieveContext: async () => '',
			generateDraft: async () => [
				{
					id: randomUUID(),
					phaseId: 'phase-a',
					phaseTitle: '准备',
					title: '收集资料',
					priority: 'high' as const,
				},
				{
					id: randomUUID(),
					phaseId: 'phase-b',
					phaseTitle: '执行',
					title: '提交申请',
					priority: 'medium' as const,
				},
			],
		});
		const draft = await service.start(userId, { runId, kind: 'goal', goal: '准备申请材料' });
		assert.equal(draft.kind, 'goal');
		assert.equal(draft.weekStart, null);
		assert.equal(draft.draftVersion, 2);
		assert.equal(draft.status, 'awaiting_approval');
		assert.equal(
			(await pool.query('SELECT count(*)::int AS n FROM tasks WHERE user_id=$1', [userId]))
				.rows[0].n,
			0,
		);
		const approved = await service.decide(
			userId,
			runId,
			'approve',
			(draft.draft ?? []).map((item) => ({
				id: item.id,
				selected: true,
				title: item.title,
				priority: item.priority,
				...(item.dueDate ? { dueDate: item.dueDate } : {}),
			})),
		);
		assert.equal(approved.status, 'completed');
		assert.equal(
			approved.approved?.every((item) => item.dueDate === undefined),
			true,
		);
		assert.equal(approved.progress.length, 2);
		const firstId = approved.approved![0].taskId;
		const secondId = approved.approved![1].taskId;
		await pool.query('UPDATE tasks SET completed=true WHERE id=$1', [firstId]);
		await pool.query('DELETE FROM tasks WHERE id=$1', [secondId]);
		const restarted = new PlanService(todo, new PlanRepo(pool));
		const view = await restarted.get(userId, runId);
		assert.equal(view.progress[0].completed, true);
		assert.equal(view.progress[1].missing, true);
		assert.equal(view.progress[1].completed, false);
		assert.equal((await restarted.resume(userId, runId)).createdTaskIds.length, 1);
		await assert.rejects(
			restarted.get(randomUUID(), runId),
			(error: unknown) => (error as { status?: number }).status === 404,
		);
	} finally {
		await pool.query('DELETE FROM users WHERE id=$1', [userId]).catch(() => undefined);
		await pool.end();
	}
});
