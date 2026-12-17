import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { hybridSearch } from '../src/ai/hybrid.js';
import { authorizeAiCall, recordAiUsage, resetQuotaLedgerForTests } from '../src/ai/quota.js';
import { closeNeonTcpPools } from '../src/db/neon-tcp-bridge.js';
import { env } from '../src/env.js';
import { KbRepo } from '../src/kb-repo.js';
import { handleMcpJsonRpc } from '../src/mcp/server.js';
import { MemoryRepo } from '../src/memory-repo.js';
import { planPool, PlanRepo } from '../src/plans/repo.js';
import { PostgresRepo } from '../src/repo.js';

const url = process.env.PLAN_TEST_DATABASE_URL;

function unitVector(dim: number, hotIndex: number): number[] {
	const vec = new Array<number>(dim).fill(0);
	vec[hotIndex] = 1;
	return vec;
}

test('real PostgreSQL 18 + pgvector full-stack HTTP, CTE governance, quota lock, and MCP audit', {
	skip: !url,
}, async () => {
	const pool = new pg.Pool({ connectionString: url, max: 4 });
	const beforeUrl = env.POSTGRES_URL_NON_POOLING;
	const beforeUnpooled = env.DATABASE_URL_UNPOOLED;
	const beforeDb = env.DATABASE_URL;
	const beforeMode = env.REPO_MODE;
	const beforeShared = process.env.AI_SHARED_KEY_FALLBACK;
	const beforeDash = process.env.DASHSCOPE_API_KEY;
	const beforeLimit = process.env.AI_DAILY_CHAT_LIMIT;
	const createdUserIds: string[] = [];
	const auditRequestTag = `pg-audit-${randomUUID()}`;

	env.POSTGRES_URL_NON_POOLING = url!;
	env.DATABASE_URL_UNPOOLED = url!;
	env.DATABASE_URL = url!;
	env.REPO_MODE = 'postgres';
	process.env.AI_SHARED_KEY_FALLBACK = 'on';
	process.env.DASHSCOPE_API_KEY = 'sk-real-pg-offline-test';
	process.env.AI_DAILY_CHAT_LIMIT = '2';

	const repo = new PostgresRepo();
	const app = createApp(repo, 'postgres', {
		enabled: () => false,
		getOpenid: async () => null,
		check: async () => ({ pass: true }),
	});
	const server = app.listen(0, '127.0.0.1');
	await new Promise<void>((resolve) => server.once('listening', resolve));
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

	const register = async (prefix: string) => {
		const res = await fetch(`${base}/api/auth/register`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'X-Auth-Mode': 'bearer' },
			body: JSON.stringify({
				username: `${prefix}-${randomUUID().slice(0, 8)}`,
				password: 'pg-audit-password-123',
			}),
		});
		assert.equal(res.status, 201);
		const data = (await res.json()) as { token: string; user: { id: string } };
		createdUserIds.push(data.user.id);
		return {
			userId: data.user.id,
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${data.token}`,
			},
		};
	};

	try {
		const userA = await register('pg-audit-a');
		const userB = await register('pg-audit-b');

		// 1. Tag create + color: null clear + task partial update + atomic deleteTag CTE cleanup
		const tagRes = await fetch(`${base}/api/tags`, {
			method: 'POST',
			headers: userA.headers,
			body: JSON.stringify({ name: 'PG回归标签', color: '#3b82f6' }),
		});
		assert.equal(tagRes.status, 201);
		const tag = (await tagRes.json()) as { id: string; color?: string | null };

		const clearColor = await fetch(`${base}/api/tags/${tag.id}`, {
			method: 'PATCH',
			headers: userA.headers,
			body: JSON.stringify({ color: null }),
		});
		assert.equal(clearColor.status, 200);
		const clearedTag = (await clearColor.json()) as { color?: string | null };
		assert.equal(clearedTag.color ?? null, null);

		const taskRes = await fetch(`${base}/api/tasks`, {
			method: 'POST',
			headers: userA.headers,
			body: JSON.stringify({
				title: 'PG任务初始化',
				description: '保留描述',
				priority: 'high',
				recurrence: 'daily',
				tagIds: [tag.id],
			}),
		});
		assert.equal(taskRes.status, 201);
		const task = (await taskRes.json()) as { id: string };

		const partialPatch = await fetch(`${base}/api/tasks/${task.id}`, {
			method: 'PATCH',
			headers: userA.headers,
			body: JSON.stringify({ title: 'PG任务改名', completed: true }),
		});
		assert.equal(partialPatch.status, 200);
		const patched = (await partialPatch.json()) as {
			title: string;
			description?: string;
			doneToday?: boolean;
		};
		assert.equal(patched.title, 'PG任务改名');
		assert.equal(patched.description, '保留描述');
		assert.equal(patched.doneToday, true);

		const delTag = await fetch(`${base}/api/tags/${tag.id}`, {
			method: 'DELETE',
			headers: userA.headers,
		});
		assert.equal(delTag.status, 204);
		const tasksAfterDel = (await (
			await fetch(`${base}/api/tasks`, { headers: userA.headers })
		).json()) as Array<{ tagIds: string[] }>;
		assert.deepEqual(tasksAfterDel[0].tagIds, []);

		// 2. Real pgvector 1024-dim search + hybridSearch + MemoryRepo CTE governance
		const kbRepo = new KbRepo();
		const vecA = unitVector(1024, 3);
		const vecB = unitVector(1024, 9);
		await kbRepo.create(userA.userId, {
			title: '真实PG验收文档',
			content: 'PostgreSQL 18 与 pgvector 1024 维余弦检索验证说明：截止日期为2027年1月15日。',
			source: 'note',
			contentHash: createHash('sha256').update('real-pg-kb-1').digest('hex'),
			embedding: vecA,
		});
		await kbRepo.create(userB.userId, {
			title: '隔离用户文档',
			content: '仅属于用户 B 的私密向量文档',
			source: 'note',
			contentHash: createHash('sha256').update('real-pg-kb-b').digest('hex'),
			embedding: vecB,
		});

		const kbHits = await kbRepo.searchTopK(userA.userId, vecA, 5);
		assert.equal(kbHits.length, 1);
		assert.equal(kbHits[0].title, '真实PG验收文档');

		const offlineHits = await hybridSearch('kb', {
			apiKey: '',
			userId: userA.userId,
			query: 'pgvector 余弦检索截止日期是什么时候？',
		});
		assert.equal(offlineHits.length, 1);
		assert.match(offlineHits[0].content, /2027年1月15日/);

		const memRepo = new MemoryRepo();
		await memRepo.create(userA.userId, {
			kind: 'preference',
			content: '周一晚上不能排任务，需要夜校',
			contentHash: createHash('sha256').update('pg-mem-1').digest('hex'),
			embedding: vecA,
			source: 'user_explicit',
		});
		await memRepo.create(userA.userId, {
			kind: 'preference',
			content: '改成周一晚上可以排任务了',
			contentHash: createHash('sha256').update('pg-mem-2').digest('hex'),
			embedding: vecA,
			source: 'user_explicit',
		});
		const reactivated = await memRepo.create(userA.userId, {
			kind: 'preference',
			content: '周一晚上不能排任务，需要夜校',
			contentHash: createHash('sha256').update('pg-mem-1').digest('hex'),
			embedding: vecA,
			source: 'user_explicit',
		});
		assert.equal(reactivated.duplicate, false);
		const activeMems = await memRepo.list(userA.userId);
		assert.equal(activeMems.length, 1);
		assert.match(activeMems[0].content, /周一晚上不能排任务/);

		// 3. Concurrent shared-key quota lock over real ai_usage_ledger
		const burst = await Promise.allSettled(
			Array.from({ length: 5 }, () => authorizeAiCall(repo, userA.userId, 'chat')),
		);
		const fulfilled = burst.filter((r) => r.status === 'fulfilled');
		const rejected = burst.filter((r) => r.status === 'rejected');
		assert.equal(fulfilled.length, 2);
		assert.equal(rejected.length, 3);
		for (const r of fulfilled) {
			await recordAiUsage({
				userId: userA.userId,
				feature: 'chat',
				model: 'qwen-plus',
				usedSharedKey: r.value.usedSharedKey,
				reservationId: r.value.reservationId,
				tokensIn: 10,
				tokensOut: 5,
				latencyMs: 5,
				status: 'ok',
				requestId: auditRequestTag,
			});
		}

		// 4. PlanRun leaseToken stripped in MCP resource + account cascade cleanup
		const planRepo = new PlanRepo(pool);
		const runId = randomUUID();
		await planRepo.create({
			runId,
			userId: userA.userId,
			goal: '验证真实 PG MCP 脱敏',
			model: 'qwen-plus',
			kind: 'goal',
			requestHash: 'pg-audit-plan-hash',
			weekStart: null,
		});
		await planRepo.claim(runId, ['awaiting_approval', 'generating']);
		const mcpRes = await handleMcpJsonRpc(
			{
				jsonrpc: '2.0',
				id: 1,
				method: 'resources/read',
				params: { uri: 'todo://plans/active' },
			},
			{ repo, userId: userA.userId },
		);
		assert.ok(mcpRes?.result);
		const contents = (mcpRes.result as { contents: Array<{ text: string }> }).contents;
		const activePlans = JSON.parse(contents[0].text) as Array<Record<string, unknown>>;
		assert.equal(activePlans.length, 1);
		assert.equal('leaseToken' in activePlans[0], false);
		assert.equal('leaseExpiresAt' in activePlans[0], false);

		const mcpIsolated = await handleMcpJsonRpc(
			{
				jsonrpc: '2.0',
				id: 2,
				method: 'resources/read',
				params: { uri: 'todo://plans/active' },
			},
			{ repo, userId: userB.userId },
		);
		assert.ok(mcpIsolated?.result);
		const bPlans = JSON.parse(
			(mcpIsolated.result as { contents: Array<{ text: string }> }).contents[0].text,
		) as unknown[];
		assert.equal(bPlans.length, 0);

		// Delete user A via HTTP and verify cascade cleanup in PostgreSQL
		const delAcc = await fetch(`${base}/api/profile/account`, {
			method: 'DELETE',
			headers: userA.headers,
			body: JSON.stringify({ confirm: 'DELETE' }),
		});
		assert.equal(delAcc.status, 200);
		assert.equal(
			(await pool.query('SELECT count(*)::int AS n FROM users WHERE id=$1', [userA.userId]))
				.rows[0].n,
			0,
		);
		assert.equal(
			(
				await pool.query('SELECT count(*)::int AS n FROM plan_runs WHERE user_id=$1', [
					userA.userId,
				])
			).rows[0].n,
			0,
		);
		assert.equal(
			(
				await pool.query(
					'SELECT count(*)::int AS n FROM ai_usage_ledger WHERE request_id=$1 AND user_id IS NULL',
					[auditRequestTag],
				)
			).rows[0].n,
			2,
		);
	} finally {
		resetQuotaLedgerForTests();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await pool
			.query(
				'DELETE FROM ai_usage_ledger WHERE request_id = $1 OR user_id = ANY($2::uuid[])',
				[auditRequestTag, createdUserIds],
			)
			.catch(() => undefined);
		if (createdUserIds.length > 0) {
			await pool
				.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds])
				.catch(() => undefined);
		}
		await planPool()
			.end()
			.catch(() => undefined);
		await closeNeonTcpPools();
		env.POSTGRES_URL_NON_POOLING = beforeUrl;
		env.DATABASE_URL_UNPOOLED = beforeUnpooled;
		env.DATABASE_URL = beforeDb;
		env.REPO_MODE = beforeMode;
		for (const [k, v] of [
			['AI_SHARED_KEY_FALLBACK', beforeShared],
			['DASHSCOPE_API_KEY', beforeDash],
			['AI_DAILY_CHAT_LIMIT', beforeLimit],
		] as const) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		await pool.end();
	}
});
