import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import type { TodoRepo } from '../src/repo.js';
import { env } from '../src/env.js';
import { encryptKey } from '../src/ai/secrets.js';
import { runChatGraph } from '../src/chat/graph.js';
import { ChatTurnRepo, turnRequestHash } from '../src/chat/turn-repo.js';
import { ChatToolEffects } from '../src/agent-runtime/tool-effects.js';
import { planPool } from '../src/plans/repo.js';

const url = process.env.PLAN_TEST_DATABASE_URL;
test('LangGraph chat uses checkpoints and commits tool effect and final reply', {
	skip: !url,
}, async () => {
	const pool = new pg.Pool({ connectionString: url, max: 4 });
	const beforeUrl = env.POSTGRES_URL_NON_POOLING;
	const beforeMode = env.REPO_MODE;
	const beforeSecret = env.AI_KEY_ENCRYPTION_SECRET;
	const originalFetch = globalThis.fetch;
	const userId = randomUUID();
	const sessionId = randomUUID();
	const turnId = randomUUID();
	try {
		env.POSTGRES_URL_NON_POOLING = url!;
		env.REPO_MODE = 'postgres';
		env.AI_KEY_ENCRYPTION_SECRET = 'offline-graph-test-secret';
		const key = encryptKey('sk-offline-graph');
		const repo = { getEncryptedAiKey: async () => key } as unknown as TodoRepo;
		await pool.query('INSERT INTO users (id,username,password_hash) VALUES ($1,$2,$3)', [
			userId,
			`graph-test-${userId}`,
			'test',
		]);
		await pool.query('INSERT INTO chat_sessions (id,user_id,title) VALUES ($1,$2,$3)', [
			sessionId,
			userId,
			'graph',
		]);
		await pool.query(
			"INSERT INTO chat_messages (id,session_id,role,content) VALUES ($1,$2,'user','建一个任务')",
			[randomUUID(), sessionId],
		);
		await pool.query('UPDATE chat_sessions SET msg_count=1 WHERE id=$1', [sessionId]);
		const turns = new ChatTurnRepo(pool);
		const claimed = await turns.claim(
			userId,
			turnId,
			turnRequestHash({ message: '建一个任务', sessionId }),
		);
		await turns.attachSession(claimed.runId, userId, sessionId);
		let calls = 0;
		globalThis.fetch = async (_input, init) => {
			assert.equal(
				new Headers(init?.headers).get('Authorization'),
				'Bearer sk-offline-graph',
			);
			calls += 1;
			return Response.json({
				choices: [
					{
						message:
							calls === 1
								? {
										content: '',
										tool_calls: [
											{
												id: 'call-create-1',
												function: {
													name: 'create_task',
													arguments: JSON.stringify({
														title: '练习算法',
													}),
												},
											},
										],
									}
								: { content: '已建立算法练习任务' },
					},
				],
				usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
			});
		};
		const result = await runChatGraph({
			runId: claimed.runId,
			userId,
			userName: '测试',
			message: '建一个任务',
			session: {
				id: sessionId,
				title: 'graph',
				summary: null,
				msgCount: 1,
				lastActiveAt: new Date().toISOString(),
			},
			repo,
			turns,
			toolEffects: new ChatToolEffects(pool),
			signal: AbortSignal.timeout(30_000),
			buildContext: async () => [
				{ role: 'system', content: '测试' },
				{ role: 'user', content: '建一个任务' },
			],
		});
		assert.equal(calls, 2);
		assert.equal(result.reply, '已建立算法练习任务');
		assert.equal(result.toolTrace[0].name, 'create_task');
		assert.equal((await turns.get(userId, turnId))?.status, 'completed');
		assert.equal(
			(await pool.query('SELECT count(*)::int AS n FROM tasks WHERE user_id=$1', [userId]))
				.rows[0].n,
			1,
		);
		assert.equal(
			(
				await pool.query(
					"SELECT count(*)::int AS n FROM chat_messages WHERE session_id=$1 AND role='assistant'",
					[sessionId],
				)
			).rows[0].n,
			1,
		);
		const checkpoint = await pool.query(
			'SELECT count(*)::int AS n FROM agent_runtime.checkpoints WHERE thread_id=$1',
			[claimed.runId],
		);
		assert.ok(checkpoint.rows[0].n > 0);
		const blobs = await pool.query(
			'SELECT blob FROM agent_runtime.checkpoint_blobs WHERE thread_id=$1',
			[claimed.runId],
		);
		for (const row of blobs.rows)
			if (row.blob) assert.equal((row.blob as Buffer).includes('sk-offline-graph'), false);
	} finally {
		globalThis.fetch = originalFetch;
		await planPool()
			.end()
			.catch(() => undefined);
		env.POSTGRES_URL_NON_POOLING = beforeUrl;
		env.REPO_MODE = beforeMode;
		env.AI_KEY_ENCRYPTION_SECRET = beforeSecret;
		await pool.query('DELETE FROM users WHERE id=$1', [userId]).catch(() => undefined);
		await pool.end();
	}
});
