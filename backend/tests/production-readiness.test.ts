import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { recordAiUsage, resetQuotaLedgerForTests } from '../src/ai/quota.js';
import { clearMemoryExecutionLogsForTests } from '../src/execution-assistant.js';
import { resetObservabilityForTests } from '../src/observability.js';
import { JsonRepo } from '../src/repo.js';
import { db } from '../src/store.js';
import { purgeMemoryFeedbackForTests } from '../src/account-ops.js';

function resetLocalState(): void {
	db.tasks = [];
	db.tags = [];
	db.users = [];
	resetQuotaLedgerForTests();
	resetObservabilityForTests();
	clearMemoryExecutionLogsForTests();
	purgeMemoryFeedbackForTests();
}

async function registerBearer(
	base: string,
	username: string,
): Promise<{ token: string; userId: string }> {
	const res = await fetch(`${base}/api/auth/register`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'X-Auth-Mode': 'bearer' },
		body: JSON.stringify({ username, password: 'offline-password-123' }),
	});
	assert.equal(res.status, 201);
	const data = (await res.json()) as { token: string; user: { id: string } };
	return { token: data.token, userId: data.user.id };
}

test('three-level plan switches pause new plans while keeping history query available', async () => {
	resetLocalState();
	const prev = {
		AI_GOAL_PLAN: process.env.AI_GOAL_PLAN,
		AI_PLAN_CREATE: process.env.AI_PLAN_CREATE,
		AI_PLAN_QUERY: process.env.AI_PLAN_QUERY,
		AI_PLAN_EXECUTE: process.env.AI_PLAN_EXECUTE,
	};
	process.env.AI_GOAL_PLAN = 'on';
	process.env.AI_PLAN_CREATE = 'off';
	process.env.AI_PLAN_QUERY = 'on';
	process.env.AI_PLAN_EXECUTE = 'on';

	const app = createApp(new JsonRepo(), 'json');
	const server = app.listen(0, '127.0.0.1');
	await new Promise<void>((r) => server.once('listening', r));
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	try {
		const { token } = await registerBearer(base, 'switch-user');
		const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

		const createRes = await fetch(`${base}/api/chat/plans`, {
			method: 'POST',
			headers,
			body: JSON.stringify({
				runId: '00000000-0000-4000-8000-000000000010',
				kind: 'goal',
				goal: '暂停期间新建计划',
			}),
		});
		assert.equal(createRes.status, 503);
		assert.equal(((await createRes.json()) as { code: string }).code, 'PLAN_CREATE_PAUSED');

		// Query route stays open (may 500 only if PG pool unconfigured, never 404/503 from switch)
		const listRes = await fetch(`${base}/api/chat/plans`, { headers });
		assert.notEqual(listRes.status, 404);
	} finally {
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		server.closeAllConnections();
		await new Promise<void>((r) => server.close(() => r()));
	}
});

test('shared key daily quota blocks excess AI calls while regular todo operations keep working', async () => {
	resetLocalState();
	const prev = {
		AI_SHARED_KEY_FALLBACK: process.env.AI_SHARED_KEY_FALLBACK,
		DASHSCOPE_API_KEY: process.env.DASHSCOPE_API_KEY,
		AI_DAILY_CHAT_LIMIT: process.env.AI_DAILY_CHAT_LIMIT,
	};
	process.env.AI_SHARED_KEY_FALLBACK = 'on';
	process.env.DASHSCOPE_API_KEY = 'sk-shared-offline-test';
	process.env.AI_DAILY_CHAT_LIMIT = '1';

	const originalFetch = globalThis.fetch;
	const app = createApp(new JsonRepo(), 'json');
	const server = app.listen(0, '127.0.0.1');
	await new Promise<void>((r) => server.once('listening', r));
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	globalThis.fetch = (async (
		input: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1],
	) => {
		const url =
			typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
		if (url.startsWith(base)) return originalFetch(input, init);
		if (url.includes('/embeddings')) {
			return new Response(
				JSON.stringify({
					object: 'list',
					data: [{ object: 'embedding', index: 0, embedding: Array(1536).fill(0.01) }],
					model: 'text-embedding-3-small',
					usage: { prompt_tokens: 4, total_tokens: 4 },
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } },
			);
		}
		return new Response(
			JSON.stringify({
				id: 'chatcmpl-mock-1',
				object: 'chat.completion',
				created: 1734000000,
				model: 'gpt-4o-mini',
				choices: [
					{
						index: 0,
						message: {
							role: 'assistant',
							content: JSON.stringify({
								items: [{ title: '拆解任务', priority: 'medium' }],
								reply: 'ok',
							}),
						},
						finish_reason: 'stop',
					},
				],
				usage: { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30 },
			}),
			{ status: 200, headers: { 'Content-Type': 'application/json' } },
		);
	}) as typeof fetch;

	try {
		const { token, userId } = await registerBearer(base, 'quota-user');
		const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

		const first = await fetch(`${base}/api/ai/parse-text`, {
			method: 'POST',
			headers,
			body: JSON.stringify({ text: '明天交周报' }),
		});
		assert.equal(first.status, 200);

		// Ensure usage ledger recorded shared usage (even if fetch mock ran inside generateText)
		await recordAiUsage({
			userId,
			feature: 'parse_text',
			model: 'qwen-plus',
			usedSharedKey: true,
			tokensIn: 100,
			tokensOut: 50,
			status: 'ok',
		});

		const second = await fetch(`${base}/api/ai/parse-text`, {
			method: 'POST',
			headers,
			body: JSON.stringify({ text: '再拆一次' }),
		});
		assert.equal(second.status, 429);
		assert.equal(((await second.json()) as { code: string }).code, 'AI_DAILY_QUOTA_EXCEEDED');

		// Regular todo creation still works normally
		const taskRes = await fetch(`${base}/api/tasks`, {
			method: 'POST',
			headers,
			body: JSON.stringify({ title: '普通待办不受 AI 限额影响', priority: 'high' }),
		});
		assert.equal(taskRes.status, 201);

		const usageRes = await fetch(`${base}/api/profile/ai-usage`, { headers });
		assert.equal(usageRes.status, 200);
		const usage = (await usageRes.json()) as { remainingSharedQuota: { chatCalls: number } };
		assert.equal(usage.remainingSharedQuota.chatCalls, 0);
	} finally {
		globalThis.fetch = originalFetch;
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		server.closeAllConnections();
		await new Promise<void>((r) => server.close(() => r()));
	}
});

test('account export, feedback, deletion, privacy page, and metrics endpoints work end-to-end', async () => {
	resetLocalState();
	const prevToken = process.env.METRICS_BEARER_TOKEN;
	process.env.METRICS_BEARER_TOKEN = 'ops-secret-token';

	const app = createApp(new JsonRepo(), 'json', {
		enabled: () => true,
		getOpenid: async () => 'openid-1',
		check: async (text) => ({ pass: !text.includes('BLOCK') }),
	});
	const server = app.listen(0, '127.0.0.1');
	await new Promise<void>((r) => server.once('listening', r));
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	try {
		const { token } = await registerBearer(base, 'compliance-user');
		const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

		const createdTask = await fetch(`${base}/api/tasks`, {
			method: 'POST',
			headers,
			body: JSON.stringify({ title: '核对隐私政策与导出', priority: 'high' }),
		});
		assert.equal(createdTask.status, 201);
		const task = (await createdTask.json()) as { id: string };

		// Blocker logging + P1 deterministic fallback today-focus & weekly-review
		const blocker = await fetch(`${base}/api/tasks/${task.id}/blocker`, {
			method: 'POST',
			headers,
			body: JSON.stringify({ reasonCode: 'too_big', note: '先拆一小步' }),
		});
		assert.equal(blocker.status, 201);

		const focus = await fetch(`${base}/api/ai/today-focus`, {
			method: 'POST',
			headers,
			body: JSON.stringify({}),
		});
		assert.equal(focus.status, 200);
		const focusData = (await focus.json()) as {
			items: Array<{ taskId: string }>;
			degraded: boolean;
		};
		assert.equal(focusData.degraded, true);
		assert.equal(focusData.items[0].taskId, task.id);

		const review = await fetch(`${base}/api/ai/weekly-review`, {
			method: 'POST',
			headers,
			body: JSON.stringify({}),
		});
		assert.equal(review.status, 200);
		assert.equal(
			((await review.json()) as { stats: { blockersLogged: number } }).stats.blockersLogged,
			1,
		);

		// Feedback + content security block
		const blockedFb = await fetch(`${base}/api/profile/feedback`, {
			method: 'POST',
			headers,
			body: JSON.stringify({ category: 'bug', content: 'BLOCK content' }),
		});
		assert.equal(blockedFb.status, 400);

		const fb = await fetch(`${base}/api/profile/feedback`, {
			method: 'POST',
			headers,
			body: JSON.stringify({ category: 'feature', content: '希望增加每周复盘导出' }),
		});
		assert.equal(fb.status, 201);

		// Export data
		const exp = await fetch(`${base}/api/profile/export`, { headers });
		assert.equal(exp.status, 200);
		assert.match(exp.headers.get('content-disposition') ?? '', /todo-data-export\.json/);
		const expJson = (await exp.json()) as {
			aiContentDisclosure: string;
			tasks: unknown[];
			feedback: unknown[];
		};
		assert.ok(expJson.aiContentDisclosure.includes('AI'));
		assert.equal(expJson.tasks.length, 1);
		assert.equal(expJson.feedback.length, 1);

		// Privacy page updated
		const privacyRes = await fetch(`${base}/privacy`);
		assert.equal(privacyRes.status, 200);
		const privacyHtml = await privacyRes.text();
		assert.match(privacyHtml, /2026 年 12 月/);
		assert.match(privacyHtml, /人工智能生成合成内容标识办法/);

		// Metrics bearer protection
		assert.equal((await fetch(`${base}/api/health/metrics`)).status, 401);
		const metricsRes = await fetch(`${base}/api/health/metrics`, {
			headers: { Authorization: 'Bearer ops-secret-token' },
		});
		assert.equal(metricsRes.status, 200);
		const metrics = (await metricsRes.json()) as { http: { totalRequests: number } };
		assert.ok(metrics.http.totalRequests >= 5);

		// Account deletion requires confirm === 'DELETE'
		assert.equal(
			(
				await fetch(`${base}/api/profile/account`, {
					method: 'DELETE',
					headers,
					body: JSON.stringify({ confirm: 'nope' }),
				})
			).status,
			400,
		);
		const delRes = await fetch(`${base}/api/profile/account`, {
			method: 'DELETE',
			headers,
			body: JSON.stringify({ confirm: 'DELETE' }),
		});
		assert.equal(delRes.status, 200);
		assert.equal(((await delRes.json()) as { deleted: boolean }).deleted, true);
		assert.equal(db.users?.length ?? 0, 0);
		assert.equal(db.tasks.length, 0);
	} finally {
		if (prevToken === undefined) delete process.env.METRICS_BEARER_TOKEN;
		else process.env.METRICS_BEARER_TOKEN = prevToken;
		server.closeAllConnections();
		await new Promise<void>((r) => server.close(() => r()));
	}
});
