import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import type { Task } from '@todo/shared';
import { ChatTurnRepo, turnRequestHash } from '../src/chat/turn-repo.js';
import { ChatToolEffects } from '../src/agent-runtime/tool-effects.js';

const url = process.env.PLAN_TEST_DATABASE_URL;
test('chat turn claim, effect transaction, replay and unknown outcome', {
	skip: !url,
}, async () => {
	const pool = new pg.Pool({ connectionString: url, max: 4 });
	const userId = randomUUID();
	const anotherUser = randomUUID();
	const sessionId = randomUUID();
	const clientTurnId = randomUUID();
	const turns = new ChatTurnRepo(pool);
	const effects = new ChatToolEffects(pool);
	try {
		for (const id of [userId, anotherUser])
			await pool.query('INSERT INTO users (id,username,password_hash) VALUES ($1,$2,$3)', [
				id,
				`turn-test-${id}`,
				'test',
			]);
		await pool.query('INSERT INTO chat_sessions (id,user_id,title) VALUES ($1,$2,$3)', [
			sessionId,
			userId,
			'回归',
		]);
		const hash = turnRequestHash({ message: '建任务', sessionId });
		const first = await turns.claim(userId, clientTurnId, hash);
		assert.equal(first.fresh, true);
		assert.equal(first.turn.status, 'running');
		assert.equal((await turns.claim(userId, clientTurnId, hash)).turn.status, 'running');
		await assert.rejects(
			turns.claim(userId, clientTurnId, turnRequestHash({ message: '改内容', sessionId })),
			(error: unknown) => (error as { code?: string }).code === 'TURN_ID_CONFLICT',
		);
		assert.equal(await turns.get(anotherUser, clientTurnId), null);
		await turns.attachSession(first.runId, userId, sessionId);
		const now = new Date().toISOString();
		const task: Task = {
			id: randomUUID(),
			title: '复习面试',
			priority: 'high',
			completed: false,
			recurrence: 'once',
			tagIds: [],
			createdAt: now,
			updatedAt: now,
		};
		const effect = await effects.createTask(first.runId, 'tool-a', userId, task);
		const replay = await effects.createTask(first.runId, 'tool-a', userId, task);
		assert.deepEqual(replay, effect);
		assert.equal(
			(await pool.query('SELECT count(*)::int AS n FROM tasks WHERE user_id=$1', [userId]))
				.rows[0].n,
			1,
		);
		const lostCommitPool = {
			query: (...args: Parameters<typeof pool.query>) => pool.query(...args),
			connect: async () => {
				const client = await pool.connect();
				return {
					query: async (...args: Parameters<typeof client.query>) => {
						const result = await client.query(...args);
						if (args[0] === 'COMMIT')
							throw Object.assign(new Error('commit response lost'), {
								code: 'ECONNRESET',
							});
						return result;
					},
					release: () => client.release(),
				};
			},
		} as unknown as pg.Pool;
		const uncertainEffect = await new ChatToolEffects(lostCommitPool).createTask(
			first.runId,
			'tool-c',
			userId,
			{ ...task, title: '补充练习' },
		);
		assert.equal(uncertainEffect.ok, true);
		assert.deepEqual(await effects.get(first.runId, 'tool-c'), uncertainEffect);
		assert.equal(
			(await pool.query('SELECT count(*)::int AS n FROM tasks WHERE user_id=$1', [userId]))
				.rows[0].n,
			2,
		);
		const memory = await effects.writeMemory(first.runId, 'tool-b', userId, {
			kind: 'fact',
			content: '喜欢安静环境',
			contentHash: 'turn-memory-hash',
			embedding: null,
		});
		assert.equal(memory.ok, true);
		assert.deepEqual(
			await effects.writeMemory(first.runId, 'tool-b', userId, {
				kind: 'fact',
				content: '喜欢安静环境',
				contentHash: 'turn-memory-hash',
				embedding: null,
			}),
			memory,
		);
		assert.equal(
			(
				await pool.query('SELECT count(*)::int AS n FROM user_memories WHERE user_id=$1', [
					userId,
				])
			).rows[0].n,
			1,
		);
		const outcome = {
			reply: '任务建好了',
			toolTrace: [
				{ name: 'create_task', args: { title: task.title }, ok: true, brief: '完成' },
			],
			usageSum: {
				byModel: { 'qwen-plus': { prompt_tokens: 12, completion_tokens: 3 } },
				usageComplete: true,
				prompt_tokens: 12,
				completion_tokens: 3,
			},
			finalModel: 'qwen-plus',
		};
		await pool.query(
			"INSERT INTO chat_messages (id,session_id,role,content) VALUES ($1,$2,'user','建任务')",
			[randomUUID(), sessionId],
		);
		await pool.query('UPDATE chat_sessions SET msg_count=1 WHERE id=$1', [sessionId]);
		const completed = await new ChatTurnRepo(lostCommitPool).finish(
			first.runId,
			userId,
			sessionId,
			outcome,
		);
		assert.equal(completed.status, 'completed');
		assert.equal(completed.result?.usage.prompt_tokens, 12);
		assert.equal((await turns.claim(userId, clientTurnId, hash)).turn.status, 'completed');
		assert.equal(
			(
				await pool.query(
					"SELECT count(*)::int AS n FROM chat_messages WHERE session_id=$1 AND role='assistant'",
					[sessionId],
				)
			).rows[0].n,
			1,
		);
		const otherId = randomUUID();
		const stale = await turns.claim(userId, otherId, turnRequestHash({ message: '未知' }));
		await pool.query(
			"UPDATE chat_turns SET lease_expires_at=now()-interval '1 second' WHERE id=$1",
			[stale.runId],
		);
		assert.equal((await turns.get(userId, otherId))?.status, 'outcome_unknown');
		assert.equal(
			(await turns.claim(userId, otherId, turnRequestHash({ message: '未知' }))).fresh,
			false,
		);
	} finally {
		await pool
			.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [[userId, anotherUser]])
			.catch(() => undefined);
		await pool.end();
	}
});
