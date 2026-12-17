import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import type pg from 'pg';

export interface BusinessFlowSimReport {
	turnsCompleted: number;
	chitchatPromptTokens: number;
	chitchatEmbedCalls: number;
	chitchatRerankCalls: number;
	ragRetrievedChunkFound: boolean;
	planCrashRecovered: boolean;
	planTasksCount: number;
	blockerRecorded: boolean;
	replanDraftCreated: boolean;
	mcpCrossUserIsolated: boolean;
	mcpReadOnlyBlocked: boolean;
}

export async function runBusinessFlowSimulation(): Promise<BusinessFlowSimReport> {
	// Strip production DB URLs before importing DB modules
	const envKeys = [
		'DATABASE_URL',
		'DATABASE_URL_UNPOOLED',
		'POSTGRES_URL_NON_POOLING',
		'REPO_MODE',
		'AI_GOAL_PLAN',
		'AI_PLAN_CREATE',
		'AI_PLAN_EXECUTE',
		'AI_PLAN_QUERY',
		'AI_SHARED_KEY_FALLBACK',
		'DASHSCOPE_API_KEY',
		'AGENT_STREAM',
		'AI_RAG_MODE',
		'AI_LIVE_EMBED',
		'MCP_READ_ONLY',
		'JWT_SECRET',
	] as const;
	const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
	for (const k of ['DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'POSTGRES_URL_NON_POOLING']) {
		delete process.env[k];
	}

	process.env.JWT_SECRET ??= 'offline-sim-jwt-secret-only-32chars!';
	const { env } = await import('../src/env.js');
	const prevRepoMode = env.REPO_MODE;
	const prevJwtSecret = env.JWT_SECRET;
	env.JWT_SECRET ??= process.env.JWT_SECRET;

	const { isolatedPostgres } = await import('../tests/helpers/postgres.js');
	const db = await isolatedPostgres();
	const schemaPath = new URL('../schema.sql', import.meta.url);
	await db.pg.exec(await readFile(schemaPath, 'utf8'));

	// Create LangGraph PostgresSaver tables inside agent_runtime schema
	await db.pg.exec(`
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
		db.pg
			.query(text, params)
			.then((r) => ({ rows: r.rows, rowCount: r.rowCount ?? r.rows.length }));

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
	const pgAdapterPool = {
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
		end: async () => undefined,
	} as unknown as pg.Pool;

	const { setRuntimePoolForTests } = await import('../src/db/pg-pool.js');
	const { setPlanWriteFaultForTests } = await import('../src/plans/repo.js');
	const { createApp } = await import('../src/app.js');
	const { PostgresRepo } = await import('../src/repo.js');
	const { MemoryRepo } = await import('../src/memory-repo.js');
	const { signToken } = await import('../src/auth.js');
	const { estimateTokens } = await import('../src/ai/context-budget.js');

	env.REPO_MODE = 'postgres';
	process.env.REPO_MODE = 'postgres';
	process.env.AI_GOAL_PLAN = 'on';
	process.env.AI_PLAN_CREATE = 'on';
	process.env.AI_PLAN_EXECUTE = 'on';
	process.env.AI_PLAN_QUERY = 'on';
	process.env.AI_SHARED_KEY_FALLBACK = 'on';
	process.env.DASHSCOPE_API_KEY = 'sk-sim-offline-test';
	process.env.AGENT_STREAM = 'off';
	process.env.AI_RAG_MODE = 'offline_local';
	process.env.AI_LIVE_EMBED = 'off';
	process.env.JWT_SECRET ??= 'offline-sim-jwt-secret-only-32chars!';

	setRuntimePoolForTests(pgAdapterPool);

	const repo = new PostgresRepo();
	const userA = await repo.createUser(`sim-a-${randomUUID().slice(0, 6)}`, 'offline-hash-a');
	const userB = await repo.createUser(`sim-b-${randomUUID().slice(0, 6)}`, 'offline-hash-b');
	const tokenA = await signToken(userA.id, userA.username);
	const tokenB = await signToken(userB.id, userB.username);

	const app = createApp(repo, 'postgres', {
		enabled: () => false,
		getOpenid: async () => null,
		check: async () => ({ pass: true }),
	});
	const server = app.listen(0, '127.0.0.1');
	await new Promise<void>((r) => server.once('listening', r));
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

	const originalFetch = globalThis.fetch;
	let embedCalls = 0;
	let rerankCalls = 0;
	let lastSystemPrompt = '';
	let chitchatPromptTokens = 0;

	globalThis.fetch = (async (
		input: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1],
	) => {
		const url =
			typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

		if (url.startsWith(base)) {
			return originalFetch(input, init);
		}
		if (!url.includes('dashscope.aliyuncs.com')) {
			throw new Error(`Unexpected external fetch blocked by offline simulation: ${url}`);
		}
		if (url.includes('/embeddings')) {
			embedCalls += 1;
			return Response.json({ data: [{ index: 0, embedding: Array(1024).fill(0.01) }] });
		}
		if (url.includes('/rerank')) {
			rerankCalls += 1;
			return Response.json({ output: { results: [{ index: 0, relevance_score: 0.99 }] } });
		}

		// DashScope /chat/completions deterministic mock
		const body = JSON.parse(String(init?.body ?? '{}')) as {
			messages?: Array<{ role: string; content: string }>;
			tools?: unknown[];
		};
		const msgs = body.messages ?? [];
		const sysMsg = msgs.find((m) => m.role === 'system')?.content ?? '';
		lastSystemPrompt = sysMsg;
		const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content ?? '';
		const hasToolResult = msgs.some((m) => m.role === 'tool');

		// Plan generation JSON mode (generateText calls chat/completions with system="你是待办计划助手...")
		if (sysMsg.includes('待办计划助手')) {
			const tomorrow = new Date(Date.now() + 86_400_000 + 8 * 3600_000)
				.toISOString()
				.slice(0, 10);
			const planPayload = {
				deadlineEvidence: '',
				phases: [
					{
						title: '阶段一：核心拆解',
						items: [
							{
								title: '梳理接口契约与依赖清单',
								priority: 'high',
								dueDate: tomorrow,
							},
							{ title: '编写核心集成测试', priority: 'medium', dueDate: tomorrow },
						],
					},
					{
						title: '阶段二：压测验收',
						items: [{ title: '完成离线压测与报告导出', priority: 'high' }],
					},
				],
			};
			return Response.json({
				id: 'chatcmpl-plan',
				model: 'qwen-plus',
				choices: [
					{
						index: 0,
						message: { role: 'assistant', content: JSON.stringify(planPayload) },
						finish_reason: 'stop',
					},
				],
				usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 },
			});
		}

		// Chat Agent loop turns
		if (lastUser === '你好') {
			chitchatPromptTokens = estimateTokens(`${sysMsg}\n${lastUser}`);
			return Response.json({
				id: 'chatcmpl-1',
				model: 'qwen-flash',
				choices: [
					{
						index: 0,
						message: {
							role: 'assistant',
							content: '你好主人！今天有什么待办需要我安排吗？',
						},
						finish_reason: 'stop',
					},
				],
				usage: {
					prompt_tokens: chitchatPromptTokens,
					completion_tokens: 18,
					total_tokens: chitchatPromptTokens + 18,
				},
			});
		}

		if (hasToolResult) {
			return Response.json({
				id: 'chatcmpl-after-tool',
				model: 'qwen-flash',
				choices: [
					{
						index: 0,
						message: { role: 'assistant', content: '已为你妥善记录并更新最新约束。' },
						finish_reason: 'stop',
					},
				],
				usage: { prompt_tokens: 80, completion_tokens: 14, total_tokens: 94 },
			});
		}

		if (lastUser.includes('周三晚上不能排任务') && !lastUser.includes('改成')) {
			return Response.json({
				id: 'chatcmpl-mem1',
				model: 'qwen-flash',
				choices: [
					{
						index: 0,
						message: {
							role: 'assistant',
							content: '',
							tool_calls: [
								{
									id: 'tc_mem_1',
									type: 'function',
									function: {
										name: 'write_memory',
										arguments: JSON.stringify({
											kind: 'preference',
											content: '周三晚上不能排任务，要接孩子',
										}),
									},
								},
							],
						},
						finish_reason: 'tool_calls',
					},
				],
				usage: { prompt_tokens: 100, completion_tokens: 24, total_tokens: 124 },
			});
		}

		if (lastUser.includes('改成周三可以')) {
			return Response.json({
				id: 'chatcmpl-mem2',
				model: 'qwen-flash',
				choices: [
					{
						index: 0,
						message: {
							role: 'assistant',
							content: '',
							tool_calls: [
								{
									id: 'tc_mem_2',
									type: 'function',
									function: {
										name: 'write_memory',
										arguments: JSON.stringify({
											kind: 'preference',
											content: '改成周三可以，周五晚上不能排',
										}),
									},
								},
							],
						},
						finish_reason: 'tool_calls',
					},
				],
				usage: { prompt_tokens: 100, completion_tokens: 24, total_tokens: 124 },
			});
		}

		return Response.json({
			id: 'chatcmpl-kb',
			model: 'qwen-flash',
			choices: [
				{
					index: 0,
					message: {
						role: 'assistant',
						content:
							'根据[资料1]，星河项目最终验收日期是2026年10月18日，验收负责人是林工。',
					},
					finish_reason: 'stop',
				},
			],
			usage: { prompt_tokens: 140, completion_tokens: 25, total_tokens: 165 },
		});
	}) as typeof fetch;

	const reqJson = async (token: string, path: string, method = 'GET', body?: unknown) => {
		const res = await originalFetch(`${base}${path}`, {
			method,
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${token}`,
			},
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		});
		const json = await res.json().catch(() => ({}));
		return { status: res.status, json: json as Record<string, unknown> };
	};

	try {
		// ── Turn 1: Chitchat (skip_chitchat, 0 embed/rerank calls, <= 850 tokens) ──
		const t1 = await reqJson(tokenA, '/api/chat/send', 'POST', { message: '你好' });
		assert.equal(t1.status, 200);
		assert.equal(embedCalls, 0);
		assert.equal(rerankCalls, 0);
		assert.ok(
			chitchatPromptTokens <= 850,
			`Expected chitchat prompt tokens <= 850, got ${chitchatPromptTokens}`,
		);
		assert.ok(!lastSystemPrompt.includes('【可用技能目录'));
		const chitchatEmbedCalls = embedCalls;
		const chitchatRerankCalls = rerankCalls;

		// ── Turn 2: Hard constraint capture (Monday + Wednesday) ───────────────────
		const memRepo = new MemoryRepo();
		await memRepo.create(userA.id, {
			kind: 'preference',
			content: '周一晚上不能排任务，要上夜校',
			contentHash: createHash('sha256').update('周一晚上不能排任务，要上夜校').digest('hex'),
			embedding: null,
			source: 'user_explicit',
		});
		const t2 = await reqJson(tokenA, '/api/chat/send', 'POST', {
			sessionId: t1.json.sessionId,
			message: '记住，我每天最多安排 3 个核心任务，周三晚上不能排任务',
		});
		assert.equal(t2.status, 200);

		// ── Turn 3: Entity-keyed supersede + reactivation without deadlock ────────
		const t3 = await reqJson(tokenA, '/api/chat/send', 'POST', {
			sessionId: t1.json.sessionId,
			message: '记住，改成周三可以，周五晚上不能排',
		});
		assert.equal(t3.status, 200);
		const memsAfterT3 = (await reqJson(tokenA, '/api/chat/memories')).json as unknown as Array<{
			content: string;
		}>;
		const contentsAfterT3 = memsAfterT3.map((m) => m.content);
		assert.ok(contentsAfterT3.some((c) => c.includes('周一晚上不能排任务')));
		assert.ok(contentsAfterT3.some((c) => c.includes('改成周三可以')));
		assert.ok(!contentsAfterT3.some((c) => c === '周三晚上不能排任务，要接孩子'));

		// Reactivate Wednesday restriction cleanly without 23505 deadlock
		const reactivated = await memRepo.create(userA.id, {
			kind: 'preference',
			content: '周三晚上不能排任务，要接孩子',
			contentHash: createHash('sha256').update('周三晚上不能排任务，要接孩子').digest('hex'),
			embedding: null,
			source: 'user_explicit',
		});
		assert.equal(reactivated.duplicate, false);

		// ── Turn 4: KB upload (>800 chars, tail evidence at char 650+) + mixed-turn RAG ──
		const longKbContent = `${'星河项目的交付小组每周同步开发、设计和测试风险。会议记录需要写明负责人与下周动作。'.repeat(20)}星河项目最终验收日期是2026年10月18日，验收负责人是林工。`;
		assert.ok(longKbContent.length > 700);
		const kbUpload = await reqJson(tokenA, '/api/kb/items', 'POST', {
			title: '星河项目交付计划',
			content: longKbContent,
			source: 'note',
		});
		assert.equal(kbUpload.status, 201);

		const t4 = await reqJson(tokenA, '/api/chat/send', 'POST', {
			sessionId: t1.json.sessionId,
			message: '早安，帮我看看星河项目资料里验收截止日期',
		});
		assert.equal(t4.status, 200);
		const ragRetrievedChunkFound =
			lastSystemPrompt.includes('[资料1]') && lastSystemPrompt.includes('2026年10月18日');
		assert.ok(
			ragRetrievedChunkFound,
			'Expected [资料1] with tail deadline in Turn 4 system prompt',
		);

		// ── Turn 5: Goal plan + simulated mid-write crash + resume() + idempotent replay + blocker ──
		const runId = randomUUID();
		const planStart = await reqJson(tokenA, '/api/chat/plans', 'POST', {
			runId,
			kind: 'goal',
			goal: '完成项目压测与发布验收',
			sessionId: t1.json.sessionId,
		});
		assert.equal(planStart.status, 200);
		assert.equal(planStart.json.status, 'awaiting_approval');
		const draft = planStart.json.draft as Array<{
			id: string;
			title: string;
			priority: string;
			dueDate?: string;
		}>;
		assert.equal(draft.length, 3);
		assert.equal((await repo.listTasks(userA.id)).length, 0);

		let faultTriggered = false;
		setPlanWriteFaultForTests(() => {
			if (!faultTriggered) {
				faultTriggered = true;
				throw Object.assign(new Error('simulated mid-write crash after first commit'), {
					code: 'SIM_MID_WRITE_CRASH',
				});
			}
		});
		const decisionItems = draft.map((d, i) => ({
			id: d.id,
			selected: i < 2,
			title: d.title,
			priority: d.priority,
			...(d.dueDate ? { dueDate: d.dueDate } : {}),
		}));
		const crashed = await reqJson(tokenA, `/api/chat/plans/${runId}/decision`, 'POST', {
			decision: 'approve',
			items: decisionItems,
		});
		assert.equal(crashed.status, 200);
		assert.equal(crashed.json.status, 'failed');
		assert.equal((crashed.json.createdTaskIds as string[]).length, 1);

		setPlanWriteFaultForTests(null);
		const resumed = await reqJson(tokenA, `/api/chat/plans/${runId}/resume`, 'POST');
		assert.equal(resumed.status, 200);
		assert.equal(resumed.json.status, 'completed');
		const createdTaskIds = resumed.json.createdTaskIds as string[];
		assert.equal(createdTaskIds.length, 2);

		// Idempotent replay of resume()
		const replayed = await reqJson(tokenA, `/api/chat/plans/${runId}/resume`, 'POST');
		assert.equal(replayed.status, 200);
		assert.equal(replayed.json.status, 'completed');
		assert.equal((replayed.json.createdTaskIds as string[]).length, 2);
		const effectRows = await db.pg.query(
			'SELECT count(*)::int AS n FROM plan_task_effects WHERE run_id = $1',
			[runId],
		);
		assert.equal((effectRows.rows[0] as { n: number }).n, 2);

		// Record blocker
		const blockerRes = await reqJson(
			tokenA,
			`/api/tasks/${createdTaskIds[0]}/blocker`,
			'POST',
			{ reasonCode: 'too_big', note: '模块太大先拆小步' },
		);
		assert.equal(blockerRes.status, 201);

		// ── Turn 6: Replan + MCP Tools & Trace Isolation & Read-Only Guard ─────────
		const replanRunId = randomUUID();
		const replanRes = await reqJson(tokenA, `/api/chat/plans/${runId}/replan`, 'POST', {
			newRunId: replanRunId,
			reason: '接口契约拆得太大，重新调整剩余步骤',
		});
		assert.equal(replanRes.status, 200);
		assert.equal(replanRes.json.status, 'awaiting_approval');

		// MCP as User A
		const mcpTasks = await reqJson(tokenA, '/api/mcp', 'POST', {
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/call',
			params: { name: 'todo_list_tasks', arguments: {} },
		});
		assert.equal(mcpTasks.status, 200);

		const mcpDiag = await reqJson(tokenA, '/api/mcp', 'POST', {
			jsonrpc: '2.0',
			id: 2,
			method: 'tools/call',
			params: { name: 'todo_diagnose_plan', arguments: { runId } },
		});
		assert.equal(mcpDiag.status, 200);

		const mcpTraceA = await reqJson(tokenA, '/api/mcp', 'POST', {
			jsonrpc: '2.0',
			id: 3,
			method: 'tools/call',
			params: { name: 'todo_get_execution_trace', arguments: { runId, scope: 'plan' } },
		});
		const traceAPayload = JSON.parse(
			(mcpTraceA.json.result as { content: Array<{ text: string }> }).content[0].text,
		) as { items: unknown[]; untrustedDataNotice: string };
		assert.ok(traceAPayload.items.length > 0);
		assert.match(traceAPayload.untrustedDataNotice, /只作背景引用/);

		const mcpRawEvidence = await reqJson(tokenA, '/api/mcp', 'POST', {
			jsonrpc: '2.0',
			id: 4,
			method: 'tools/call',
			params: { name: 'todo_recall_raw_evidence', arguments: { query: '验收截止日期' } },
		});
		const rawEvPayload = JSON.parse(
			(mcpRawEvidence.json.result as { content: Array<{ text: string }> }).content[0].text,
		) as { items: Array<{ content: string }>; untrustedDataNotice: string };
		assert.ok(rawEvPayload.items.length > 0);
		assert.match(rawEvPayload.untrustedDataNotice, /只作背景引用/);

		// Cross-user isolation: User B MUST NOT see User A's plan trace!
		const mcpTraceB = await reqJson(tokenB, '/api/mcp', 'POST', {
			jsonrpc: '2.0',
			id: 5,
			method: 'tools/call',
			params: { name: 'todo_get_execution_trace', arguments: { runId, scope: 'plan' } },
		});
		const traceBPayload = JSON.parse(
			(mcpTraceB.json.result as { content: Array<{ text: string }> }).content[0].text,
		) as { items: unknown[] };
		assert.equal(traceBPayload.items.length, 0);

		// MCP_READ_ONLY=on blocks writes & weekly_review(saveMemory=true)
		process.env.MCP_READ_ONLY = 'on';
		const mcpRoCreate = await reqJson(tokenA, '/api/mcp', 'POST', {
			jsonrpc: '2.0',
			id: 6,
			method: 'tools/call',
			params: { name: 'todo_create_task', arguments: { title: 'blocked write' } },
		});
		assert.equal((mcpRoCreate.json.result as { isError?: boolean }).isError, true);

		const mcpRoReview = await reqJson(tokenA, '/api/mcp', 'POST', {
			jsonrpc: '2.0',
			id: 7,
			method: 'tools/call',
			params: { name: 'todo_weekly_review', arguments: { saveMemory: true } },
		});
		assert.equal((mcpRoReview.json.result as { isError?: boolean }).isError, true);

		return {
			turnsCompleted: 6,
			chitchatPromptTokens,
			chitchatEmbedCalls,
			chitchatRerankCalls,
			ragRetrievedChunkFound,
			planCrashRecovered:
				crashed.json.status === 'failed' && resumed.json.status === 'completed',
			planTasksCount: createdTaskIds.length,
			blockerRecorded: blockerRes.status === 201,
			replanDraftCreated: replanRes.json.status === 'awaiting_approval',
			mcpCrossUserIsolated: traceBPayload.items.length === 0,
			mcpReadOnlyBlocked:
				(mcpRoCreate.json.result as { isError?: boolean }).isError === true &&
				(mcpRoReview.json.result as { isError?: boolean }).isError === true,
		};
	} finally {
		globalThis.fetch = originalFetch;
		setPlanWriteFaultForTests(null);
		setRuntimePoolForTests(undefined);
		env.REPO_MODE = prevRepoMode;
		env.JWT_SECRET = prevJwtSecret;
		for (const [k, v] of Object.entries(prevEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		server.closeAllConnections();
		await new Promise<void>((r) => server.close(() => r()));
		await db.close();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const report = await runBusinessFlowSimulation();
	console.log(JSON.stringify(report, null, 2));
}
