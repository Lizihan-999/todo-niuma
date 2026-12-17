import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import type pg from 'pg';
import { ChatToolEffects } from '../src/agent-runtime/tool-effects.js';
import { getSkillById, listSkillCatalog, matchSkillByIntent } from '../src/agent/skills.js';
import { AGENT_TOOLS, type AgentToolContext } from '../src/agent/tools.js';
import { WriteBudget } from '../src/agent/write-budget.js';
import { ChatRepo } from '../src/chat-repo.js';
import { buildChatContext, extractRecentActivatedSkills } from '../src/chat/context.js';
import { maybeSummarize } from '../src/chat/summarizer.js';
import { setRuntimePoolForTests } from '../src/db/pg-pool.js';
import { env } from '../src/env.js';
import { KbRepo } from '../src/kb-repo.js';
import { MemoryRepo } from '../src/memory-repo.js';
import { validatePlanDraftConstraints } from '../src/plans/graph.js';
import { PlanRepo } from '../src/plans/repo.js';
import { JsonRepo, PostgresRepo } from '../src/repo.js';
import { db } from '../src/store.js';
import { isolatedPostgres } from './helpers/postgres.js';

test('AGENT_TOOLS exposes complete_task, update_task, propose_goal_plan, replan_goal_plan and forbids delete_task', () => {
	const names = new Set(AGENT_TOOLS.map((t) => t.name));
	assert.equal(names.has('complete_task'), true);
	assert.equal(names.has('update_task'), true);
	assert.equal(names.has('propose_goal_plan'), true);
	assert.equal(names.has('replan_goal_plan'), true);
	assert.equal(names.has('delete_task'), false, 'delete_task must be physically excluded from Agent action space');
});

test('complete_task and update_task handle once vs daily tasks cleanly in JsonRepo and Postgres ChatToolEffects', async () => {
	// 1. JsonRepo path
	db.tasks = [];
	db.tags = [];
	db.users = [];
	const prevRepoMode = env.REPO_MODE;
	env.REPO_MODE = 'json';
	try {
		const jsonRepo = new JsonRepo();
		const completeTool = AGENT_TOOLS.find((t) => t.name === 'complete_task')!;
		const updateTool = AGENT_TOOLS.find((t) => t.name === 'update_task')!;
		const nowIso = new Date().toISOString();

		const onceTask = await jsonRepo.createTask('u-json', {
			id: randomUUID(),
			title: '交季度总结',
			completed: false,
			dueDate: '2026-12-18',
			priority: 'medium',
			tagIds: [],
			createdAt: nowIso,
			updatedAt: nowIso,
			recurrence: 'once',
		});
		const dailyTask = await jsonRepo.createTask('u-json', {
			id: randomUUID(),
			title: '晨间冥想10分钟',
			completed: false,
			recurrence: 'daily',
			priority: 'low',
			tagIds: [],
			createdAt: nowIso,
			updatedAt: nowIso,
		});

		const jsonCtx: AgentToolContext = {
			userId: 'u-json',
			repo: jsonRepo,
			apiKey: '',
			memoryRepo: new MemoryRepo(),
			writeBudget: new WriteBudget(2),
		};

		const cOnce = await completeTool.run({ taskId: onceTask.id }, jsonCtx);
		assert.equal(cOnce.ok, true);
		const afterOnceList = await jsonRepo.listTasks('u-json');
		assert.equal(afterOnceList.find((t) => t.id === onceTask.id)?.completed, true);

		const cDaily = await completeTool.run({ taskId: dailyTask.id }, jsonCtx);
		assert.equal(cDaily.ok, true);
		const rawJsonDaily = db.tasks.find((t) => t.id === dailyTask.id);
		assert.equal(rawJsonDaily?.completed, false, 'underlying daily task.completed storage field must stay false');
		const dailyView = (await jsonRepo.listTasks('u-json')).find((t) => t.id === dailyTask.id);
		assert.equal(dailyView?.doneToday, true);
		assert.equal(dailyView?.streak, 1);

		const uOnce = await updateTool.run(
			{
				taskId: onceTask.id,
				due_date: '2026-12-22',
				priority: 'high',
				title: '交年度与季度总结',
			},
			jsonCtx,
		);
		assert.equal(uOnce.ok, true);
		const updatedOnce = (await jsonRepo.listTasks('u-json')).find((t) => t.id === onceTask.id);
		assert.equal(updatedOnce?.dueDate, '2026-12-22');
		assert.equal(updatedOnce?.priority, 'high');
		assert.equal(updatedOnce?.title, '交年度与季度总结');

		// Clear due_date with explicit null
		const cleared = await updateTool.run({ taskId: onceTask.id, due_date: null }, jsonCtx);
		assert.equal(cleared.ok, true);
		assert.equal((await jsonRepo.listTasks('u-json')).find((t) => t.id === onceTask.id)?.dueDate, undefined);
	} finally {
		env.REPO_MODE = prevRepoMode;
	}

	// 2. Durable PostgreSQL ChatToolEffects single-transaction & receipt idempotency path
	const pgDb = await isolatedPostgres();
	const prevMode2 = env.REPO_MODE;
	env.REPO_MODE = 'postgres';
	const adaptQuery = (text: string, params?: unknown[]) =>
		pgDb.pg.query(text, params).then((r) => ({
			rows: r.rows,
			rowCount: r.rowCount ?? r.rows.length,
		}));
	const pgPool = {
		query: (text: string, params?: unknown[]) => adaptQuery(text, params),
		connect: async () => ({
			query: (text: string, params?: unknown[]) => adaptQuery(text, params),
			release: () => undefined,
		}),
	} as unknown as pg.Pool;
	setRuntimePoolForTests(pgPool);

	try {
		await pgDb.pg.exec(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));
		const pgRepo = new PostgresRepo();
		const memRepo = new MemoryRepo();
		const completeTool = AGENT_TOOLS.find((t) => t.name === 'complete_task')!;
		const updateTool = AGENT_TOOLS.find((t) => t.name === 'update_task')!;
		const blockerTool = AGENT_TOOLS.find((t) => t.name === 'record_blocker')!;

		const user = await pgRepo.createUser('effects-user', 'offline');
		const turnId = randomUUID();
		await pgDb.pg.query(
			`INSERT INTO chat_turns (id, user_id, request_hash, status, lease_token, lease_expires_at)
			 VALUES ($1, $2, 'hash-1', 'running', $3, now() + interval '60 seconds')`,
			[turnId, user.id, randomUUID()],
		);

		const nowIso = new Date().toISOString();
		const pgOnce = await pgRepo.createTask(user.id, {
			id: randomUUID(),
			title: '整理报销发票',
			completed: false,
			dueDate: '2026-12-18',
			priority: 'medium',
			tagIds: [],
			createdAt: nowIso,
			updatedAt: nowIso,
			recurrence: 'once',
		});
		const pgDaily = await pgRepo.createTask(user.id, {
			id: randomUUID(),
			title: '背单词30个',
			completed: false,
			recurrence: 'daily',
			priority: 'medium',
			tagIds: [],
			createdAt: nowIso,
			updatedAt: nowIso,
		});

		const effects = new ChatToolEffects(pgPool);
		const pgCtx: AgentToolContext = {
			userId: user.id,
			repo: pgRepo,
			apiKey: '',
			memoryRepo: memRepo,
			writeBudget: new WriteBudget(2),
			turnId,
			toolEffects: effects,
		};

		// Idempotent once task completion
		const r1 = await completeTool.run({ taskId: pgOnce.id }, { ...pgCtx, toolCallId: 'tc-comp-1' });
		const r1Replay = await completeTool.run({ taskId: pgOnce.id }, { ...pgCtx, toolCallId: 'tc-comp-1' });
		assert.equal(r1.ok, true);
		assert.deepEqual(r1Replay, r1);
		assert.equal((await pgRepo.listTasks(user.id)).find((t) => t.id === pgOnce.id)?.completed, true);

		// Daily habit check-in via ChatToolEffects
		const rDaily = await completeTool.run(
			{ taskId: pgDaily.id },
			{ ...pgCtx, toolCallId: 'tc-daily-1' },
		);
		assert.equal(rDaily.ok, true);
		const dailyTaskOut = (rDaily as { ok: true; task: { recurrence: string; streak: number } }).task;
		assert.equal(dailyTaskOut.recurrence, 'daily');
		assert.equal(dailyTaskOut.streak, 1);
		const rawDailyRow = await pgDb.pg.query<{ completed: boolean }>(
			'SELECT completed FROM tasks WHERE id = $1',
			[pgDaily.id],
		);
		assert.equal(rawDailyRow.rows[0].completed, false, 'tasks.completed must remain false for daily habit');

		// Single-transaction update_task
		const rUpd = await updateTool.run(
			{ taskId: pgOnce.id, due_date: '2026-12-25', priority: 'high' },
			{ ...pgCtx, toolCallId: 'tc-upd-1' },
		);
		assert.equal(rUpd.ok, true);
		const afterUpd = (await pgRepo.listTasks(user.id)).find((t) => t.id === pgOnce.id);
		assert.equal(afterUpd?.dueDate, '2026-12-25');
		assert.equal(afterUpd?.priority, 'high');

		// Single-transaction record_blocker writes execution log AND sanitized observation memory atomically
		const rBlock = await blockerTool.run(
			{
				taskId: pgOnce.id,
				reasonCode: 'too_big',
				note: '财务系统需要先导出一整年的明细单',
			},
			{ ...pgCtx, toolCallId: 'tc-block-1' },
		);
		assert.equal(rBlock.ok, true);
		assert.equal((rBlock as { ok: true; memorySaved: boolean }).memorySaved, true);
		const mems = await memRepo.list(user.id);
		assert.equal(mems.length, 1);
		assert.equal(mems[0].kind, 'observation');
		assert.ok(mems[0].content.includes('整理报销发票'));
	} finally {
		setRuntimePoolForTests(undefined);
		env.REPO_MODE = prevMode2;
		await pgDb.close();
	}
});

test('todo-planning-architect skill matches planning intents and retains SOP across clarifying turns', async () => {
	const skill = getSkillById('todo-planning-architect');
	assert.ok(skill, 'todo-planning-architect must be loaded from skills/todo-planning-architect/SKILL.md');
	assert.ok(skill.sopPrompt.includes('模糊度门禁'));
	assert.equal(matchSkillByIntent('帮我做个三个月雅思备考计划')?.id, 'todo-planning-architect');
	assert.equal(listSkillCatalog().some((s) => s.id === 'todo-planning-architect'), true);

	const retained = extractRecentActivatedSkills([
		{ role: 'user', content: '我想准备雅思' },
		{
			role: 'tool',
			content: JSON.stringify({
				name: 'activate_skill',
				args: { skill_id: 'todo-planning-architect' },
				ok: true,
				brief: '已加载技能 SOP：交互式待办规划与排期架构师',
			}),
		},
		{ role: 'assistant', content: '你目标几月考试？每天大概能留出多少时间？' },
	]);
	assert.equal(retained.length, 1);
	assert.equal(retained[0].id, 'todo-planning-architect');

	const pgDb = await isolatedPostgres();
	const prevRepoMode = env.REPO_MODE;
	env.REPO_MODE = 'postgres';
	try {
		await pgDb.pg.exec(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));
		const repo = new PostgresRepo();
		const chatRepo = new ChatRepo();
		const user = await repo.createUser('plan-skill-user', 'offline');
		const session = await chatRepo.createSession(user.id, 'planning-turn');
		await chatRepo.addMessages(session.id, [
			{ role: 'user', content: '我想准备雅思' },
			{
				role: 'tool',
				content: JSON.stringify({
					name: 'activate_skill',
					args: { skill_id: 'todo-planning-architect' },
					ok: true,
					brief: '已加载技能 SOP：交互式待办规划与排期架构师',
				}),
			},
			{ role: 'assistant', content: '你目标几月考试？每天大概能留出多少时间？' },
		]);

		const msgs = await buildChatContext({
			chatRepo,
			kb: new KbRepo(),
			apiKey: '',
			userId: user.id,
			userName: 'tester',
			message: '好的，每天1小时',
			session,
		});
		const sys = String(msgs[0].content);
		assert.ok(
			sys.includes('交互式待办规划与排期架构师') && sys.includes('模糊度门禁'),
			'Short clarifying reply on Turn 2 must retain Turn 1 activated planning SOP',
		);
	} finally {
		env.REPO_MODE = prevRepoMode;
		await pgDb.close();
	}
});

test('validatePlanDraftConstraints enforces clause-level weekday overrides, daily caps, deadlines, and duplicates', () => {
	// 2026-12-16 is Wednesday (UTC day 3), 2026-12-18 is Friday (UTC day 5)
	const res = validatePlanDraftConstraints(
		[
			{ id: '1', title: '周三词汇训练', dueDate: '2026-12-16', priority: 'medium' },
			{ id: '2', title: '周五模考A', dueDate: '2026-12-18', priority: 'high' },
			{ id: '3', title: '周四听力1', dueDate: '2026-12-17', priority: 'medium' },
			{ id: '4', title: '周四听力2', dueDate: '2026-12-17', priority: 'medium' },
			{ id: '5', title: '超期冲刺', dueDate: '2026-12-31', priority: 'high' },
			{ id: '6', title: '已存在旧待办', dueDate: '2026-12-19', priority: 'low' },
		],
		{
			constraintContext: [
				'- [preference] 每天最多排1个任务',
				'- [preference] 改成周三可以排学习，周五晚上不能排任何任务',
			].join('\n'),
			openTaskTitles: ['已存在旧待办'],
			today: '2026-12-16',
			targetDate: '2026-12-25',
		},
	);

	assert.equal(res.ok, false);
	assert.deepEqual(res.forbiddenWeekdays, [5], 'Wednesday must be allowed while Friday is forbidden');
	assert.equal(res.dailyCap, 1);
	assert.ok(!res.violations.some((v) => v.includes('周三')), 'Wednesday task must NOT be flagged');
	assert.ok(res.violations.some((v) => v.includes('周五')), 'Friday task MUST be flagged');
	assert.ok(
		res.violations.some((v) => v.includes('2026-12-17') && v.includes('超过每日最多')),
		'Daily cap violation MUST be flagged',
	);
	assert.ok(res.violations.some((v) => v.includes('晚于目标截止日期')), 'TargetDate bound violation MUST be flagged');
	assert.ok(res.violations.some((v) => v.includes('已有未完成待办重复')), 'Duplicate open task MUST be flagged');
});

test('PlanRepo.create rejects cross-tenant omitted-sessionId collision with 409 RUN_ID_CONFLICT and maybeSummarize preserves mutating tool rows', async () => {
	const pgDb = await isolatedPostgres();
	const prevRepoMode = env.REPO_MODE;
	env.REPO_MODE = 'postgres';
	const adaptQuery = (text: string, params?: unknown[]) =>
		pgDb.pg.query(text, params).then((r) => ({
			rows: r.rows,
			rowCount: r.rowCount ?? r.rows.length,
		}));
	const pgPool = {
		query: (text: string, params?: unknown[]) => adaptQuery(text, params),
		connect: async () => ({
			query: (text: string, params?: unknown[]) => adaptQuery(text, params),
			release: () => undefined,
		}),
	} as unknown as pg.Pool;
	setRuntimePoolForTests(pgPool);
	const origFetch = globalThis.fetch;

	try {
		await pgDb.pg.exec(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));
		const repo = new PostgresRepo();
		const chatRepo = new ChatRepo();
		const planRepo = new PlanRepo(pgPool);
		const alice = await repo.createUser('alice-tenant', 'offline');
		const bob = await repo.createUser('bob-tenant', 'offline');
		const aliceSession = await chatRepo.createSession(alice.id, 'alice-chat');

		// Bob tries to create a plan reusing Alice's session UUID as runId without passing sessionId
		await assert.rejects(
			() =>
				planRepo.create({
					runId: aliceSession.id,
					userId: bob.id,
					requestHash: 'hash-bob-collision',
					goal: '跨租户碰撞探测',
					model: 'qwen-plus',
					weekStart: '2026-12-14',
				}),
			(err: unknown) =>
				(err as { status?: number; code?: string })?.status === 409 &&
				(err as { code?: string })?.code === 'RUN_ID_CONFLICT',
		);

		// Verify maybeSummarize includes mutating tool execution traces in summarizer prompt
		await chatRepo.addMessages(aliceSession.id, [
			{ role: 'user', content: '把季度报告任务勾掉' },
			{
				role: 'tool',
				content: JSON.stringify({
					name: 'complete_task',
					ok: true,
					brief: '已完成「季度报告」',
				}),
			},
			{ role: 'assistant', content: '搞定，已经帮你勾选完成啦。' },
		]);

		let capturedPrompt = '';
		globalThis.fetch = async (_input, init) => {
			capturedPrompt = String(init?.body ?? '');
			return Response.json({
				model: 'qwen-turbo',
				choices: [{ message: { content: '已完成季度报告待办。' } }],
				usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
			});
		};

		await maybeSummarize({
			chatRepo,
			apiKey: 'sk-test-summarizer',
			userId: alice.id,
			usedSharedKey: false,
			sessionId: aliceSession.id,
			prevCount: 23,
			newCount: 24,
			oldSummary: null,
			signal: AbortSignal.timeout(5_000),
		});

		assert.ok(
			capturedPrompt.includes('[工具执行:complete_task] 已完成「季度报告」'),
			'Summarizer transcript must preserve mutating tool execution facts',
		);
	} finally {
		globalThis.fetch = origFetch;
		setRuntimePoolForTests(undefined);
		env.REPO_MODE = prevRepoMode;
		await pgDb.close();
	}
});
