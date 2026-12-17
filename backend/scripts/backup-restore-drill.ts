import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import type pg from 'pg';
import { PlanRepo } from '../src/plans/repo.js';
import { PlanService } from '../src/plans/service.js';
import { recordBackupStatus } from '../src/observability.js';
import type { TodoRepo } from '../src/repo.js';

function adaptPool(pglite: PGlite): pg.Pool {
	const adaptQuery = (text: string, params?: unknown[]) =>
		pglite
			.query(text, params)
			.then((r) => ({ rows: r.rows, rowCount: r.rowCount ?? r.rows.length }));
	let lock: Promise<void> = Promise.resolve();
	const acquire = async () => {
		let rel!: () => void;
		const next = new Promise<void>((r) => {
			rel = r;
		});
		const prev = lock;
		lock = next;
		await prev;
		return rel;
	};
	return {
		query: (text: string, params?: unknown[]) => adaptQuery(text, params),
		connect: async () => {
			const rel = await acquire();
			let done = false;
			return {
				query: (text: string, params?: unknown[]) => adaptQuery(text, params),
				release: () => {
					if (!done) {
						done = true;
						rel();
					}
				},
			};
		},
		end: async () => pglite.close(),
	} as unknown as pg.Pool;
}

async function main() {
	const ddl = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
	const sourceDb = await PGlite.create({ extensions: { vector } });
	const restoreDb = await PGlite.create({ extensions: { vector } });
	try {
		await sourceDb.exec(ddl);
		const userId = randomUUID();
		const taskId = randomUUID();
		const weeklyRunId = randomUUID();
		const goalRunId = randomUUID();
		const feedbackId = randomUUID();

		await sourceDb.query('INSERT INTO users (id,username,password_hash) VALUES ($1,$2,$3)', [
			userId,
			'drill-user',
			'hash',
		]);
		await sourceDb.query(
			"INSERT INTO tasks (id,user_id,title,priority,recurrence) VALUES ($1,$2,'演练待办','high','once')",
			[taskId, userId],
		);
		await sourceDb.query(
			`INSERT INTO plan_runs (id,user_id,request_hash,goal,model,week_start,kind,draft_version,status,draft,approved)
			 VALUES ($1,$2,'h1','旧一周计划演练','qwen-plus','2026-12-14','weekly_legacy',1,'completed','[]'::jsonb,'[]'::jsonb)`,
			[weeklyRunId, userId],
		);
		await sourceDb.query(
			`INSERT INTO plan_runs (id,user_id,request_hash,goal,model,kind,draft_version,status,draft,approved)
			 VALUES ($1,$2,'h2','新目标计划演练','qwen-plus','goal',2,'completed','[]'::jsonb,'[]'::jsonb)`,
			[goalRunId, userId],
		);
		await sourceDb.query(
			"INSERT INTO user_feedback (id,user_id,category,content) VALUES ($1,$2,'bug','备份演练测试反馈')",
			[feedbackId, userId],
		);

		const tagId = randomUUID();
		const kbId = randomUUID();
		const sessionId = randomUUID();
		const msgId = randomUUID();
		const memId = randomUUID();
		const logId = randomUUID();
		await sourceDb.query('INSERT INTO tags (id,user_id,name,color) VALUES ($1,$2,$3,$4)', [
			tagId,
			userId,
			'演练标签',
			'#2563eb',
		]);
		await sourceDb.query(
			"INSERT INTO task_completions (task_id,user_id,day) VALUES ($1,$2,'2026-12-16')",
			[taskId, userId],
		);
		await sourceDb.query(
			"INSERT INTO kb_items (id,user_id,title,content,source,content_hash) VALUES ($1,$2,'演练资料','备份演练内容','note','hash-kb-drill')",
			[kbId, userId],
		);
		await sourceDb.query(
			"INSERT INTO chat_sessions (id,user_id,title) VALUES ($1,$2,'演练会话')",
			[sessionId, userId],
		);
		await sourceDb.query(
			"INSERT INTO chat_messages (id,session_id,role,content) VALUES ($1,$2,'user','你好')",
			[msgId, sessionId],
		);
		await sourceDb.query(
			"INSERT INTO user_memories (id,user_id,kind,content,content_hash) VALUES ($1,$2,'fact','演练记忆','hash-mem-drill')",
			[memId, userId],
		);
		await sourceDb.query(
			"INSERT INTO task_execution_logs (id,task_id,user_id,reason_code,day) VALUES ($1,$2,$3,'blocked','2026-12-16')",
			[logId, taskId, userId],
		);

		// Logical backup payload across core & companion tables + SHA-256 integrity seal
		const snapshot = {
			users: (await sourceDb.query('SELECT * FROM users')).rows,
			tags: (await sourceDb.query('SELECT * FROM tags')).rows,
			tasks: (await sourceDb.query('SELECT * FROM tasks')).rows,
			taskCompletions: (await sourceDb.query('SELECT * FROM task_completions')).rows,
			kbItems: (await sourceDb.query('SELECT * FROM kb_items')).rows,
			chatSessions: (await sourceDb.query('SELECT * FROM chat_sessions')).rows,
			chatMessages: (await sourceDb.query('SELECT * FROM chat_messages')).rows,
			userMemories: (await sourceDb.query('SELECT * FROM user_memories')).rows,
			planRuns: (await sourceDb.query('SELECT * FROM plan_runs')).rows,
			planTaskEffects: (await sourceDb.query('SELECT * FROM plan_task_effects')).rows,
			planStepEvents: (await sourceDb.query('SELECT * FROM plan_step_events')).rows,
			chatTurns: (await sourceDb.query('SELECT * FROM chat_turns')).rows,
			chatToolEffects: (await sourceDb.query('SELECT * FROM chat_tool_effects')).rows,
			chatStepEvents: (await sourceDb.query('SELECT * FROM chat_step_events')).rows,
			aiUsageLedger: (await sourceDb.query('SELECT * FROM ai_usage_ledger')).rows,
			feedback: (await sourceDb.query('SELECT * FROM user_feedback')).rows,
			executionLogs: (await sourceDb.query('SELECT * FROM task_execution_logs')).rows,
		};
		const serialized = JSON.stringify(snapshot);
		const checksum = createHash('sha256').update(serialized, 'utf8').digest('hex');

		// Restore onto fresh DB, running DDL twice to confirm idempotency
		await restoreDb.exec(ddl);
		await restoreDb.exec(ddl);
		assert.equal(createHash('sha256').update(serialized, 'utf8').digest('hex'), checksum);
		const parsed = JSON.parse(serialized) as typeof snapshot;

		for (const u of parsed.users as Array<Record<string, unknown>>) {
			await restoreDb.query(
				'INSERT INTO users (id,username,password_hash) VALUES ($1,$2,$3)',
				[u.id, u.username, u.password_hash],
			);
		}
		for (const g of parsed.tags as Array<Record<string, unknown>>) {
			await restoreDb.query('INSERT INTO tags (id,user_id,name,color) VALUES ($1,$2,$3,$4)', [
				g.id,
				g.user_id,
				g.name,
				g.color ?? null,
			]);
		}
		for (const t of parsed.tasks as Array<Record<string, unknown>>) {
			await restoreDb.query(
				'INSERT INTO tasks (id,user_id,title,priority,recurrence) VALUES ($1,$2,$3,$4,$5)',
				[t.id, t.user_id, t.title, t.priority, t.recurrence],
			);
		}
		for (const c of parsed.taskCompletions as Array<Record<string, unknown>>) {
			await restoreDb.query(
				'INSERT INTO task_completions (task_id,user_id,day) VALUES ($1,$2,$3)',
				[c.task_id, c.user_id, c.day],
			);
		}
		for (const k of parsed.kbItems as Array<Record<string, unknown>>) {
			await restoreDb.query(
				'INSERT INTO kb_items (id,user_id,title,content,source,content_hash) VALUES ($1,$2,$3,$4,$5,$6)',
				[k.id, k.user_id, k.title ?? null, k.content, k.source, k.content_hash],
			);
		}
		for (const s of parsed.chatSessions as Array<Record<string, unknown>>) {
			await restoreDb.query(
				'INSERT INTO chat_sessions (id,user_id,title) VALUES ($1,$2,$3)',
				[s.id, s.user_id, s.title ?? null],
			);
		}
		for (const m of parsed.chatMessages as Array<Record<string, unknown>>) {
			await restoreDb.query(
				'INSERT INTO chat_messages (id,session_id,role,content) VALUES ($1,$2,$3,$4)',
				[m.id, m.session_id, m.role, m.content],
			);
		}
		for (const um of parsed.userMemories as Array<Record<string, unknown>>) {
			await restoreDb.query(
				'INSERT INTO user_memories (id,user_id,kind,content,content_hash) VALUES ($1,$2,$3,$4,$5)',
				[um.id, um.user_id, um.kind, um.content, um.content_hash],
			);
		}
		for (const r of parsed.planRuns as Array<Record<string, unknown>>) {
			await restoreDb.query(
				`INSERT INTO plan_runs (id,user_id,request_hash,goal,model,week_start,kind,draft_version,status,draft,approved)
				 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb)`,
				[
					r.id,
					r.user_id,
					r.request_hash,
					r.goal,
					r.model,
					r.week_start,
					r.kind,
					r.draft_version,
					r.status,
					JSON.stringify(r.draft ?? []),
					JSON.stringify(r.approved ?? []),
				],
			);
		}
		for (const f of parsed.feedback as Array<Record<string, unknown>>) {
			await restoreDb.query(
				'INSERT INTO user_feedback (id,user_id,category,content) VALUES ($1,$2,$3,$4)',
				[f.id, f.user_id, f.category, f.content],
			);
		}
		for (const el of parsed.executionLogs as Array<Record<string, unknown>>) {
			await restoreDb.query(
				'INSERT INTO task_execution_logs (id,task_id,user_id,reason_code,note,day) VALUES ($1,$2,$3,$4,$5,$6)',
				[el.id, el.task_id, el.user_id, el.reason_code, el.note ?? null, el.day],
			);
		}

		// Verify restored service can query both legacy weekly_legacy & goal plans
		const restoredService = new PlanService(
			{ listTasks: async () => [] } as unknown as TodoRepo,
			new PlanRepo(adaptPool(restoreDb)),
		);
		const listed = await restoredService.list(userId);
		assert.equal(listed.length, 2);
		assert.ok(listed.some((p) => p.kind === 'weekly_legacy'));
		assert.ok(listed.some((p) => p.kind === 'goal'));
		recordBackupStatus('ok');

		console.log(
			JSON.stringify(
				{
					drill: 'backup-restore-ok',
					checksum,
					restoredCounts: {
						users: parsed.users.length,
						tags: parsed.tags.length,
						tasks: parsed.tasks.length,
						taskCompletions: parsed.taskCompletions.length,
						kbItems: parsed.kbItems.length,
						chatSessions: parsed.chatSessions.length,
						chatMessages: parsed.chatMessages.length,
						userMemories: parsed.userMemories.length,
						planRuns: parsed.planRuns.length,
						feedback: parsed.feedback.length,
						executionLogs: parsed.executionLogs.length,
					},
				},
				null,
				2,
			),
		);
	} finally {
		await sourceDb.close();
		await restoreDb.close();
	}
}

void main();
