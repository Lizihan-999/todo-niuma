import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { ChatRepo } from '../src/chat-repo.js';
import { PostgresRepo } from '../src/repo.js';
import { isolatedPostgres } from './helpers/postgres.js';
import { createApp } from '../src/app.js';
import { signToken } from '../src/auth.js';
import { KbRepo } from '../src/kb-repo.js';
import { hybridSearch } from '../src/ai/hybrid.js';
import { formatKnowledgeContext } from '../src/ai/rag-context.js';

test('PostgreSQL migration and repository contracts', async (t) => {
	const db = await isolatedPostgres();
	const repo = new PostgresRepo();
	const chat = new ChatRepo();
	const ddl = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
	// Recreate the immediate predecessor schema and retain a legacy assistant record.
	const legacyDdl = ddl
		.replace('  usage_details JSONB,\n', '')
		.replace(/ {2}priority TEXT NOT NULL DEFAULT 'normal'[^\n]*\n/, '')
		.replace(/ {2}status TEXT NOT NULL DEFAULT 'active'[^\n]*\n/, '')
		.replace('  topic_key TEXT,\n', '')
		.replace('  expires_at TIMESTAMPTZ,\n', '')
		.replace('  supersedes_id UUID,\n', '')
		.replace(/ {2}source TEXT NOT NULL DEFAULT 'agent'[^\n]*\n/, '');
	await db.pg.exec(legacyDdl);
	const a = await repo.createUser('sql-user-a', 'offline-hash-a');
	const b = await repo.createUser('sql-user-b', 'offline-hash-b');
	const legacy = await chat.createSession(a.id, 'legacy');
	await db.pg.query(
		`INSERT INTO chat_messages (id,session_id,role,content,tokens_in,tokens_out)
    VALUES ($1,$2,'assistant','legacy reply',10,2)`,
		[randomUUID(), legacy.id],
	);
	const oldAllow = process.env.MIGRATE_ALLOW_PROD;
	const oldDry = process.env.MIGRATE_DRY_RUN;
	try {
		await t.test('actual init script upgrades old schema and is idempotent', async () => {
			// The production guard is acknowledged only for offline.invalid, intercepted above.
			process.env.MIGRATE_ALLOW_PROD = '1';
			delete process.env.MIGRATE_DRY_RUN;
			const script = new URL('../scripts/init-schema.ts', import.meta.url);
			await import(`${script.href}?run=first`);
			await import(`${script.href}?run=second`);
			const usage = await chat.sumUsage(legacy.id);
			assert.equal(usage.tokensIn, 10);
			assert.equal(usage.tokensOut, 2);
			assert.equal(usage.usageComplete, false);
			assert.deepEqual(Object.keys(usage.byModel), []);
			assert.equal((await chat.listMessages(legacy.id))[0].content, 'legacy reply');
			assert.ok(
				db.statements.some((sql) => sql.includes('ADD COLUMN IF NOT EXISTS usage_details')),
			);
			assert.ok(
				db.statements.some((sql) => sql.includes('ADD COLUMN IF NOT EXISTS topic_key')),
			);
			const planId = randomUUID();
			const itemId = randomUUID();
			await db.pg.query(
				`INSERT INTO plan_runs (id,user_id,session_id,request_hash,goal,model,week_start,status)
				 VALUES ($1,$2,$3,'hash','goal','qwen-plus','2026-09-25','generating')`,
				[planId, a.id, legacy.id],
			);
			await db.pg.query(
				'INSERT INTO plan_task_effects (run_id,item_id,task_id) VALUES ($1,$2,$3)',
				[planId, itemId, randomUUID()],
			);
			await assert.rejects(
				db.pg.query(
					'INSERT INTO plan_task_effects (run_id,item_id,task_id) VALUES ($1,$2,$3)',
					[planId, itemId, randomUUID()],
				),
			);
			const goalId = randomUUID();
			await db.pg.query(
				`INSERT INTO plan_runs (id,user_id,session_id,request_hash,goal,model,kind,draft_version,status)
				 VALUES ($1,$2,$3,'goal-hash','长期目标','qwen-plus','goal',2,'generating')`,
				[goalId, a.id, legacy.id],
			);
			const goalRow = await db.pg.query<{ week_start: string | null; kind: string }>(
				'SELECT week_start,kind FROM plan_runs WHERE id=$1',
				[goalId],
			);
			assert.equal(goalRow.rows[0].week_start, null);
			assert.equal(goalRow.rows[0].kind, 'goal');
			const clientTurnId = randomUUID();
			const chatRunId = randomUUID();
			await db.pg.query(
				`INSERT INTO chat_turns (id,user_id,client_turn_id,request_hash,status)
				 VALUES ($1,$2,$3,'same-request','running')`,
				[chatRunId, a.id, clientTurnId],
			);
			await assert.rejects(
				db.pg.query(
					`INSERT INTO chat_turns (id,user_id,client_turn_id,request_hash,status)
				 VALUES ($1,$2,$3,'same-request','running')`,
					[randomUUID(), a.id, clientTurnId],
				),
			);
			await db.pg.query(
				`INSERT INTO chat_tool_effects (run_id,tool_call_id,tool_name,resource_id,result)
				 VALUES ($1,'tool-1','create_task',$2,'{}'::jsonb)`,
				[chatRunId, randomUUID()],
			);
			await assert.rejects(
				db.pg.query(
					`INSERT INTO chat_tool_effects (run_id,tool_call_id,tool_name,resource_id,result)
				 VALUES ($1,'tool-1','create_task',$2,'{}'::jsonb)`,
					[chatRunId, randomUUID()],
				),
			);
		});

		await t.test(
			'mixed-model JSONB usage survives batched writes and repository recreation',
			async () => {
				const session = await chat.createSession(a.id, 'mixed');
				await chat.addMessages(session.id, [
					{ role: 'tool', content: 'tool-result' },
					{
						role: 'assistant',
						content: 'first',
						tokensIn: 40,
						tokensOut: 8,
						usageDetails: {
							prompt_tokens: 40,
							completion_tokens: 8,
							usageComplete: true,
							byModel: {
								'qwen-turbo': { prompt_tokens: 30, completion_tokens: 6 },
								'qwen-plus': { prompt_tokens: 10, completion_tokens: 2 },
							},
						},
					},
					{
						role: 'assistant',
						content: 'second',
						tokensIn: 5,
						tokensOut: 1,
						usageDetails: {
							prompt_tokens: 5,
							completion_tokens: 1,
							usageComplete: true,
							byModel: { 'qwen-plus': { prompt_tokens: 5, completion_tokens: 1 } },
						},
					},
				]);
				await chat.touchSession(session.id, 3);
				const reloaded = new ChatRepo();
				assert.deepEqual(
					(await reloaded.listMessages(session.id)).map((row) => row.content),
					['tool-result', 'first', 'second'],
				);
				assert.deepEqual(JSON.parse(JSON.stringify(await reloaded.sumUsage(session.id))), {
					tokensIn: 45,
					tokensOut: 9,
					usageComplete: true,
					byModel: {
						'qwen-turbo': { prompt_tokens: 30, completion_tokens: 6 },
						'qwen-plus': { prompt_tokens: 15, completion_tokens: 3 },
					},
				});
				assert.equal((await reloaded.getSession(a.id, session.id))?.msgCount, 3);
			},
		);

		await t.test(
			'failed message batch is atomic and session writes increment without loss',
			async () => {
				const session = await chat.createSession(a.id, 'atomic');
				await assert.rejects(
					chat.addMessages(session.id, [
						{ role: 'user', content: 'valid' },
						{ role: 'invalid' as 'user', content: 'bad' },
					]),
				);
				assert.deepEqual(await chat.listMessages(session.id), []);
				await Promise.all(
					Array.from({ length: 5 }, (_, i) =>
						chat
							.addMessage(session.id, { role: 'user', content: String(i) })
							.then(() => chat.touchSession(session.id)),
					),
				);
				assert.equal((await chat.getSession(a.id, session.id))?.msgCount, 5);
				assert.equal((await chat.listMessages(session.id)).length, 5);
				assert.equal(await chat.getSession(b.id, session.id), undefined);
				assert.equal(await chat.deleteSession(b.id, session.id), false);
				assert.deepEqual(await chat.listSessions(b.id), []);
				assert.equal(await chat.deleteSession(a.id, session.id), true);
				assert.deepEqual(await chat.listMessages(session.id), []);
			},
		);

		await t.test(
			'HTTP auth isolates SQL tasks, tags, daily completions and chat details',
			async () => {
				const server = createApp(repo, 'postgres', {
					enabled: () => true,
					getOpenid: async () => 'offline-openid',
					check: async (text) => ({ pass: !text.includes('BLOCK') }),
				}).listen(0, '127.0.0.1');
				await new Promise<void>((resolve) => server.once('listening', resolve));
				const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
				const tokens = {
					a: await signToken(a.id, a.username),
					b: await signToken(b.id, b.username),
				};
				const request = (owner: 'a' | 'b', path: string, method = 'GET', body?: unknown) =>
					fetch(base + path, {
						method,
						headers: {
							Authorization: `Bearer ${tokens[owner]}`,
							'Content-Type': 'application/json',
						},
						...(body === undefined ? {} : { body: JSON.stringify(body) }),
					});
				try {
					const createdTag = await request('a', '/api/tags', 'POST', {
						name: 'private-tag',
					});
					assert.equal(createdTag.status, 201);
					const tag = (await createdTag.json()) as { id: string };
					const blocked = await request('a', '/api/tasks/batch', 'POST', {
						tasks: [{ title: 'safe' }, { title: 'BLOCK' }],
					});
					assert.equal(blocked.status, 400);
					assert.equal(
						((await blocked.json()) as { code: string }).code,
						'CONTENT_BLOCKED',
					);
					assert.deepEqual(await repo.listTasks(a.id), []);
					const batch = await request('a', '/api/tasks/batch', 'POST', {
						tasks: [
							{ title: 'daily', recurrence: 'daily', tagIds: [tag.id] },
							{ title: 'once' },
						],
					});
					assert.equal(batch.status, 201);
					const tasks = (await batch.json()) as Array<{ id: string; title: string }>;
					const daily = tasks.find((task) => task.title === 'daily')!;
					assert.deepEqual(await (await request('b', '/api/tasks')).json(), []);
					assert.deepEqual(await (await request('b', '/api/tags')).json(), []);
					for (const [path, method, body] of [
						[`/api/tasks/${daily.id}`, 'PATCH', { title: 'attack' }],
						[`/api/tasks/${daily.id}`, 'PATCH', { completed: true }],
						[`/api/tasks/${daily.id}`, 'DELETE', undefined],
						[`/api/tags/${tag.id}`, 'PATCH', { name: 'attack' }],
						[`/api/tags/${tag.id}`, 'DELETE', undefined],
						[`/api/chat/sessions/${legacy.id}`, 'GET', undefined],
						[`/api/chat/sessions/${legacy.id}`, 'DELETE', undefined],
					] as const)
						assert.equal((await request('b', path, method, body)).status, 404, path);
					const checked = await request('a', `/api/tasks/${daily.id}`, 'PATCH', {
						completed: true,
					});
					assert.equal(checked.status, 200);
					assert.equal(
						((await checked.json()) as { doneToday: boolean }).doneToday,
						true,
					);
					assert.equal(await repo.countRecentCompletions(b.id, '2000-01-01'), 0);
					const detail = await request('a', `/api/chat/sessions/${legacy.id}`);
					assert.equal(detail.status, 200);
					assert.equal(
						((await detail.json()) as { usage: { usageComplete: boolean } }).usage
							.usageComplete,
						false,
					);
				} finally {
					server.closeAllConnections();
					await new Promise<void>((resolve) => server.close(() => resolve()));
				}
			},
		);

		await t.test('pgvector and keyword reads remain scoped to their owner', async () => {
			const kb = new KbRepo();
			const embedding = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0));
			await kb.create(a.id, {
				content: 'private 100% note',
				source: 'note',
				contentHash: 'private-a',
				embedding,
			});
			assert.equal((await kb.list(a.id, { q: '100%' })).length, 1);
			assert.deepEqual(await kb.list(b.id, { q: '100%' }), []);
			assert.equal((await kb.searchTopK(a.id, embedding, 3)).length, 1);
			assert.deepEqual(await kb.searchTopK(b.id, embedding, 3), []);
		});

		await t.test('hybrid KB hits carry their source into numbered RAG context', async () => {
			const embedding = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0));
			await new KbRepo().create(a.id, {
				title: '项目计划',
				content: '项目验收截止日期是六月二十日。',
				source: 'pdf',
				sourceRef: '计划书.pdf',
				contentHash: 'rag-source-contract',
				embedding,
			});
			const originalFetch = globalThis.fetch;
			globalThis.fetch = async () => Response.json({ data: [{ index: 0, embedding }] });
			try {
				const hits = await hybridSearch('kb', {
					apiKey: 'offline-key',
					userId: a.id,
					query: '项目验收截止日期',
				});
				const hit = hits.find((item) => item.content.includes('六月二十日'));
				assert.equal(hit?.sourceRef, '计划书.pdf');
				assert.match(formatKnowledgeContext(hits, '项目验收截止日期'), /来源：计划书\.pdf/);
				assert.deepEqual(
					await hybridSearch('kb', {
						apiKey: 'offline-key',
						userId: b.id,
						query: '项目验收截止日期',
					}),
					[],
				);
			} finally {
				globalThis.fetch = originalFetch;
			}
		});

		await t.test(
			'actual init script bootstraps an empty database with all required columns',
			async () => {
				// Only the private in-memory instance is reset; no filesystem or external database exists.
				await db.pg.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
				const script = new URL('../scripts/init-schema.ts', import.meta.url);
				await import(`${script.href}?run=fresh`);
				const tables = await db.pg.query<{ count: number }>(
					"SELECT COUNT(*)::int AS count FROM pg_tables WHERE schemaname='public'",
				);
				assert.equal(tables.rows[0].count, 17);
				const user = await repo.createUser('fresh-user', 'offline-hash');
				const session = await chat.createSession(user.id, 'fresh');
				await chat.addMessage(session.id, {
					role: 'assistant',
					content: 'new schema',
					tokensIn: 0,
					tokensOut: 0,
					usageDetails: {
						prompt_tokens: 0,
						completion_tokens: 0,
						usageComplete: true,
						byModel: {},
					},
				});
				assert.equal((await chat.sumUsage(session.id)).usageComplete, true);
			},
		);
	} finally {
		if (oldAllow === undefined) delete process.env.MIGRATE_ALLOW_PROD;
		else process.env.MIGRATE_ALLOW_PROD = oldAllow;
		if (oldDry === undefined) delete process.env.MIGRATE_DRY_RUN;
		else process.env.MIGRATE_DRY_RUN = oldDry;
		await db.close();
	}
});
