import { createHash } from 'node:crypto';
import type { Task } from '@todo/shared';
import {
	inspectMemoryWrite,
	prepareMemoryWrite,
	type ActiveMemoryRow,
	type MemoryPriority,
	type MemorySource,
	type MemoryStatus,
} from '../ai/memory-governance.js';
import { todayBeijing } from '../beijing.js';
import { computeStreak, STREAK_WINDOW_DAYS } from '../daily.js';
import { LOCAL_USER_ID } from '../db.js';
import type { MemoryKind } from '../memory-repo.js';
import { runtimePool } from '../db/pg-pool.js';
import type pg from 'pg';
import type { ToolRunResult } from './types.js';

export function stableUuid(runId: string, toolCallId: string): string {
	const hex = createHash('sha256').update(`${runId}\0${toolCallId}`).digest('hex');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function streakWindowStart(today: string): string {
	const noonMs = Date.parse(`${today}T12:00:00+08:00`);
	return todayBeijing(noonMs - STREAK_WINDOW_DAYS * 24 * 3600 * 1000);
}

export class ChatToolEffects {
	constructor(private readonly db: pg.Pool = runtimePool()) {}

	async get(runId: string, toolCallId: string): Promise<ToolRunResult | null> {
		const { rows } = await this.db.query(
			'SELECT result FROM chat_tool_effects WHERE run_id=$1 AND tool_call_id=$2',
			[runId, toolCallId],
		);
		return (rows[0]?.result as ToolRunResult) ?? null;
	}

	private async withEffect(
		runId: string,
		toolCallId: string,
		toolName: string,
		write: (
			query: (
				sql: string,
				params: unknown[],
			) => Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>,
		) => Promise<{ resourceId: string; result: ToolRunResult }>,
	): Promise<ToolRunResult> {
		const client = await this.db.connect();
		let writeStarted = false;
		try {
			await client.query('BEGIN');
			const turn = await client.query(
				'SELECT status, lease_expires_at FROM chat_turns WHERE id=$1 FOR UPDATE',
				[runId],
			);
			if (
				turn.rows[0]?.status !== 'running' ||
				new Date(turn.rows[0].lease_expires_at).getTime() <= Date.now()
			)
				throw Object.assign(new Error('回合执行权已失效'), {
					code: 'TURN_OUTCOME_UNKNOWN',
				});
			const existing = await client.query(
				'SELECT result FROM chat_tool_effects WHERE run_id=$1 AND tool_call_id=$2',
				[runId, toolCallId],
			);
			if (existing.rows[0]) {
				await client.query('COMMIT');
				return existing.rows[0].result as ToolRunResult;
			}
			writeStarted = true;
			const { resourceId, result } = await write((sql, params) => client.query(sql, params));
			await client.query(
				'INSERT INTO chat_tool_effects (run_id,tool_call_id,tool_name,resource_id,result) VALUES ($1,$2,$3,$4,$5::jsonb)',
				[runId, toolCallId, toolName, resourceId, JSON.stringify(result)],
			);
			await client.query(
				"INSERT INTO chat_step_events (run_id,step,status) VALUES ($1,$2,'ok')",
				[runId, toolName],
			);
			await client.query('COMMIT');
			return result;
		} catch (error) {
			await client.query('ROLLBACK').catch(() => undefined);
			if (writeStarted) {
				const committed = await this.get(runId, toolCallId).catch(() => null);
				if (committed) return committed;
				const code = (error as { code?: string })?.code ?? '';
				if (
					!code ||
					code.startsWith('08') ||
					code.startsWith('57P') ||
					['ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(code)
				)
					throw Object.assign(new Error('工具写入结果无法核实，请按回合 ID 查询'), {
						code: 'TURN_OUTCOME_UNKNOWN',
					});
			}
			throw error;
		} finally {
			client.release();
		}
	}

	async runEffect(
		runId: string,
		toolCallId: string,
		toolName: string,
		write: (
			query: (
				sql: string,
				params: unknown[],
			) => Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>,
		) => Promise<{ resourceId: string; result: ToolRunResult }>,
	): Promise<ToolRunResult> {
		return this.withEffect(runId, toolCallId, toolName, write);
	}

	private async resolveEffectiveUserId(
		userId: string,
		query: (
			sql: string,
			params: unknown[],
		) => Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>,
	): Promise<string> {
		if (userId !== LOCAL_USER_ID) return userId;
		const existingLocal = await query(
			"SELECT id FROM users WHERE id = $1 OR username = 'local' LIMIT 1",
			[LOCAL_USER_ID],
		);
		if (existingLocal.rows[0]?.id) {
			return String(existingLocal.rows[0].id);
		}
		await query(
			"INSERT INTO users (id, username, password_hash) VALUES ($1, 'local', 'local-sentinel') ON CONFLICT DO NOTHING",
			[LOCAL_USER_ID],
		);
		return LOCAL_USER_ID;
	}

	async createTask(
		runId: string,
		toolCallId: string,
		userId: string,
		task: Task,
	): Promise<ToolRunResult> {
		const taskId = stableUuid(runId, toolCallId);
		return this.withEffect(runId, toolCallId, 'create_task', async (query) => {
			const effectiveUid = await this.resolveEffectiveUserId(userId, query);
			await query(
				`INSERT INTO tasks (id,user_id,title,description,completed,priority,recurrence,due_date,tag_ids)
				 VALUES ($1,$2,$3,$4,false,$5,$6,$7,'{}')`,
				[
					taskId,
					effectiveUid,
					task.title,
					task.description ?? null,
					task.priority,
					task.recurrence,
					task.dueDate ?? null,
				],
			);
			const created: Record<string, unknown> = {
				id: taskId,
				title: task.title,
				priority: task.priority,
				recurrence: task.recurrence,
			};
			if (task.dueDate !== undefined) created.dueDate = task.dueDate;
			return {
				resourceId: taskId,
				result: { ok: true, task: created, summary: `已建任务「${task.title}」` },
			};
		});
	}

	async completeTask(
		runId: string,
		toolCallId: string,
		userId: string,
		taskId: string,
		done = true,
	): Promise<ToolRunResult> {
		return this.withEffect(runId, toolCallId, 'complete_task', async (query) => {
			const target = await query(
				'SELECT id, title, recurrence, completed, priority, due_date FROM tasks WHERE id = $1 AND user_id = $2 FOR UPDATE',
				[taskId, userId],
			);
			const row = target.rows[0];
			if (!row) {
				return {
					resourceId: taskId,
					result: { ok: false, error: '任务不存在或无权操作' },
				};
			}
			const title = String(row.title ?? '');
			const recurrence = row.recurrence === 'daily' ? 'daily' : 'once';
			const priority = String(row.priority ?? 'medium');
			const dueDate = row.due_date ? String(row.due_date) : undefined;

			if (recurrence === 'daily') {
				const today = todayBeijing();
				const wStart = streakWindowStart(today);
				if (done) {
					await query(
						'INSERT INTO task_completions (task_id, user_id, day) VALUES ($1, $2, $3) ON CONFLICT (task_id, day) DO NOTHING',
						[taskId, userId, today],
					);
				} else {
					await query(
						'DELETE FROM task_completions WHERE task_id = $1 AND user_id = $2 AND day = $3',
						[taskId, userId, today],
					);
				}
				const hist = await query(
					"SELECT COALESCE(array_agg(day ORDER BY day DESC), '{}'::text[]) AS days FROM task_completions WHERE task_id = $1 AND user_id = $2 AND day > $3",
					[taskId, userId, wStart],
				);
				const days = (hist.rows[0]?.days as string[] | undefined) ?? [];
				const streak = computeStreak(days, today);
				const taskOut: Record<string, unknown> = {
					id: taskId,
					title,
					recurrence: 'daily',
					priority,
					completed: done,
					doneToday: done,
					streak,
				};
				if (dueDate !== undefined) taskOut.dueDate = dueDate;
				return {
					resourceId: taskId,
					result: {
						ok: true,
						task: taskOut,
						summary: done
							? `今日已打卡「${title}」（当前连击 ${streak} 天）`
							: `已取消今日打卡「${title}」`,
					},
				};
			}

			await query(
				'UPDATE tasks SET completed = $3, updated_at = now() WHERE id = $1 AND user_id = $2',
				[taskId, userId, done],
			);
			const taskOut: Record<string, unknown> = {
				id: taskId,
				title,
				recurrence: 'once',
				priority,
				completed: done,
			};
			if (dueDate !== undefined) taskOut.dueDate = dueDate;
			return {
				resourceId: taskId,
				result: {
					ok: true,
					task: taskOut,
					summary: done ? `已完成任务「${title}」` : `已重新打开任务「${title}」`,
				},
			};
		});
	}

	async updateTask(
		runId: string,
		toolCallId: string,
		userId: string,
		taskId: string,
		fields: {
			title?: string;
			description?: string | null;
			priority?: 'low' | 'medium' | 'high';
			dueDate?: string | null;
		},
	): Promise<ToolRunResult> {
		return this.withEffect(runId, toolCallId, 'update_task', async (query) => {
			const hasTitle = fields.title !== undefined;
			const hasDesc = 'description' in fields;
			const hasPriority = fields.priority !== undefined;
			const hasDueDate = 'dueDate' in fields;
			const updated = await query(
				`UPDATE tasks
				 SET title = CASE WHEN $3::boolean THEN $4 ELSE title END,
				     description = CASE WHEN $5::boolean THEN $6 ELSE description END,
				     priority = CASE WHEN $7::boolean THEN $8 ELSE priority END,
				     due_date = CASE WHEN $9::boolean THEN $10 ELSE due_date END,
				     updated_at = now()
				 WHERE id = $1 AND user_id = $2
				 RETURNING id, title, description, completed, priority, recurrence, due_date`,
				[
					taskId,
					userId,
					hasTitle,
					fields.title ?? '',
					hasDesc,
					fields.description ?? null,
					hasPriority,
					fields.priority ?? 'medium',
					hasDueDate,
					fields.dueDate ?? null,
				],
			);
			const row = updated.rows[0];
			if (!row) {
				return {
					resourceId: taskId,
					result: { ok: false, error: '任务不存在或无权操作' },
				};
			}
			const nextTitle = String(row.title ?? '');
			const recurrence = row.recurrence === 'daily' ? 'daily' : 'once';
			let completedVal = Boolean(row.completed);
			let doneTodayVal: boolean | undefined;
			if (recurrence === 'daily') {
				const today = todayBeijing();
				const chk = await query(
					'SELECT 1 FROM task_completions WHERE task_id = $1 AND user_id = $2 AND day = $3 LIMIT 1',
					[taskId, userId, today],
				);
				doneTodayVal = (chk.rowCount ?? chk.rows.length) > 0;
				completedVal = doneTodayVal;
			}
			const taskOut: Record<string, unknown> = {
				id: taskId,
				title: nextTitle,
				priority: String(row.priority ?? 'medium'),
				recurrence,
				completed: completedVal,
				...(doneTodayVal !== undefined ? { doneToday: doneTodayVal } : {}),
			};
			if (row.description !== null && row.description !== undefined) {
				taskOut.description = String(row.description);
			}
			if (row.due_date !== null && row.due_date !== undefined) {
				taskOut.dueDate = String(row.due_date);
			}
			return {
				resourceId: taskId,
				result: {
					ok: true,
					task: taskOut,
					summary: `已更新任务「${nextTitle}」`,
				},
			};
		});
	}

	async recordBlocker(
		runId: string,
		toolCallId: string,
		userId: string,
		input: {
			taskId: string;
			reasonCode: string;
			reasonLabel: string;
			note?: string;
			day: string;
			saveMemory: boolean;
		},
	): Promise<ToolRunResult> {
		const logId = stableUuid(runId, `${toolCallId}:blocker`);
		return this.withEffect(runId, toolCallId, 'record_blocker', async (query) => {
			const target = await query(
				'SELECT id, title FROM tasks WHERE id = $1 AND user_id = $2',
				[input.taskId, userId],
			);
			const taskRow = target.rows[0];
			if (!taskRow) {
				return {
					resourceId: input.taskId,
					result: { ok: false, error: '目标任务不存在' },
				};
			}
			const title = String(taskRow.title ?? '');
			const cleanNote = input.note?.trim().slice(0, 300) || undefined;
			const createdAt = new Date().toISOString();
			await query(
				`INSERT INTO task_execution_logs (id, task_id, user_id, reason_code, note, day)
				 VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6)
				 ON CONFLICT (id) DO NOTHING`,
				[logId, input.taskId, userId, input.reasonCode, cleanNote ?? null, input.day],
			);

			let memorySaved = false;
			if (input.saveMemory) {
				const rawMem = `任务「${title.slice(0, 60)}」执行受阻：${input.reasonLabel}${cleanNote ? `（${cleanNote.slice(0, 120)}）` : ''}`;
				const gate = inspectMemoryWrite(rawMem);
				if (gate.allowed) {
					const memContent = gate.sanitizedContent.slice(0, 500);
					const memId = stableUuid(runId, `${toolCallId}:blocker-mem`);
					const memHash = createHash('sha256').update(memContent, 'utf8').digest('hex');
					try {
						await query('SAVEPOINT sp_blocker_mem', []);
						await query(
							`INSERT INTO user_memories (id, user_id, kind, content, content_hash, priority, status, source)
							 VALUES ($1::uuid, $2::uuid, 'observation', $3, $4, 'normal', 'active', 'blocker_feedback')
							 ON CONFLICT (user_id, content_hash) DO NOTHING`,
							[memId, userId, memContent, memHash],
						);
						await query('RELEASE SAVEPOINT sp_blocker_mem', []);
						memorySaved = true;
					} catch (err) {
						await query('ROLLBACK TO SAVEPOINT sp_blocker_mem', []).catch(() => undefined);
						if ((err as { code?: string })?.code === '42703') {
							await query(
								`INSERT INTO user_memories (id, user_id, kind, content, content_hash)
								 VALUES ($1::uuid, $2::uuid, 'observation', $3, $4)
								 ON CONFLICT (user_id, content_hash) DO NOTHING`,
								[memId, userId, memContent, memHash],
							);
							memorySaved = true;
						} else {
							throw err;
						}
					}
				}
			}

			return {
				resourceId: logId,
				result: {
					ok: true,
					log: {
						id: logId,
						taskId: input.taskId,
						reasonCode: input.reasonCode,
						...(cleanNote ? { note: cleanNote } : {}),
						day: input.day,
						createdAt,
					},
					memorySaved,
					summary: `已记录阻塞原因（${input.reasonCode}）`,
				},
			};
		});
	}

	async writeMemory(
		runId: string,
		toolCallId: string,
		userId: string,
		input: {
			kind: MemoryKind;
			content: string;
			contentHash: string;
			embedding: number[] | null;
			source?: MemorySource;
			nowMs?: number;
		},
	): Promise<ToolRunResult> {
		const id = stableUuid(runId, toolCallId);
		const vector =
			input.embedding === null
				? null
				: (() => {
						if (
							!input.embedding.length ||
							input.embedding.some((n) => !Number.isFinite(n))
						)
							throw new Error('memory embedding invalid');
						return `[${input.embedding.join(',')}]`;
					})();
		return this.withEffect(runId, toolCallId, 'write_memory', async (query) => {
			let activeRows: ActiveMemoryRow[] = [];
			let legacySchema = false;
			try {
				const existingActive = await query(
					`SELECT id, kind, content, content_hash, priority, status, topic_key, expires_at, source
					 FROM user_memories
					 WHERE user_id = $1 AND status = 'active' AND (expires_at IS NULL OR expires_at > now())`,
					[userId],
				);
				activeRows = existingActive.rows.map((r) => ({
					id: r.id as string,
					kind: r.kind as MemoryKind,
					content: r.content as string,
					contentHash: r.content_hash as string,
					priority: (r.priority as MemoryPriority | undefined) ?? 'normal',
					status: (r.status as MemoryStatus | undefined) ?? 'active',
					topicKey: (r.topic_key as string | null | undefined) ?? null,
					expiresAt: r.expires_at ? new Date(r.expires_at as string).toISOString() : null,
					source: (r.source as MemorySource | undefined) ?? 'agent',
				}));
			} catch (err) {
				if ((err as { code?: string })?.code === '42703') legacySchema = true;
				else throw err;
			}

			if (legacySchema) {
				const inserted = await query(
					`INSERT INTO user_memories (id,user_id,kind,content,content_hash,embedding)
					 VALUES ($1,$2,$3,$4,$5,$6::vector)
					 ON CONFLICT (user_id,content_hash) DO NOTHING RETURNING id`,
					[id, userId, input.kind, input.content, input.contentHash, vector],
				);
				const duplicate = !inserted.rowCount;
				const resourceId = duplicate
					? ((
							await query(
								'SELECT id FROM user_memories WHERE user_id=$1 AND content_hash=$2',
								[userId, input.contentHash],
							)
						).rows[0]?.id as string)
					: id;
				if (!resourceId) throw new Error('memory effect result missing');
				return {
					resourceId,
					result: duplicate
						? { ok: true, duplicate: true, summary: '这条早记过了（去重跳过）' }
						: {
								ok: true,
								memory: {
									id: resourceId,
									kind: input.kind,
									content: input.content,
								},
								summary: `记下了（${input.kind}）`,
							},
				};
			}

			const prepared = prepareMemoryWrite(
				{
					kind: input.kind,
					content: input.content,
					contentHash: input.contentHash,
					source: input.source ?? 'user_explicit',
					nowMs: input.nowMs,
				},
				activeRows,
			);

			const cteSql =
				prepared.supersedesIds.length > 0
					? `WITH upserted AS (
							INSERT INTO user_memories (
								id, user_id, kind, content, content_hash, embedding,
								priority, status, topic_key, expires_at, supersedes_id, source
							)
							VALUES ($1,$2,$3,$4,$5,$6::vector,$7,'active',$8,$9::timestamptz,$10::uuid,$11)
							ON CONFLICT (user_id, content_hash) DO UPDATE
								SET status = 'active',
									kind = EXCLUDED.kind,
									priority = EXCLUDED.priority,
									topic_key = EXCLUDED.topic_key,
									expires_at = EXCLUDED.expires_at,
									supersedes_id = EXCLUDED.supersedes_id,
									source = EXCLUDED.source,
									embedding = COALESCE(EXCLUDED.embedding, user_memories.embedding),
									created_at = now()
								WHERE user_memories.status <> 'active'
									OR (user_memories.expires_at IS NOT NULL AND user_memories.expires_at <= now())
							RETURNING id
						), superseded AS (
							UPDATE user_memories
							SET status = 'superseded'
							WHERE user_id = $2
								AND status = 'active'
								AND content_hash <> $5
								AND id = ANY($12::uuid[])
								AND EXISTS (SELECT 1 FROM upserted)
							RETURNING id
						)
						SELECT id FROM upserted`
					: `INSERT INTO user_memories (
							id, user_id, kind, content, content_hash, embedding,
							priority, status, topic_key, expires_at, supersedes_id, source
						)
						VALUES ($1,$2,$3,$4,$5,$6::vector,$7,'active',$8,$9::timestamptz,$10::uuid,$11)
						ON CONFLICT (user_id, content_hash) DO UPDATE
							SET status = 'active',
								kind = EXCLUDED.kind,
								priority = EXCLUDED.priority,
								topic_key = EXCLUDED.topic_key,
								expires_at = EXCLUDED.expires_at,
								supersedes_id = EXCLUDED.supersedes_id,
								source = EXCLUDED.source,
								embedding = COALESCE(EXCLUDED.embedding, user_memories.embedding),
								created_at = now()
							WHERE user_memories.status <> 'active'
								OR (user_memories.expires_at IS NOT NULL AND user_memories.expires_at <= now())
						RETURNING id`;

			const execParams =
				prepared.supersedesIds.length > 0
					? [
							id,
							userId,
							prepared.kind,
							prepared.content,
							prepared.contentHash,
							vector,
							prepared.priority,
							prepared.topicKey,
							prepared.expiresAt,
							prepared.supersedesId,
							prepared.source,
							prepared.supersedesIds,
						]
					: [
							id,
							userId,
							prepared.kind,
							prepared.content,
							prepared.contentHash,
							vector,
							prepared.priority,
							prepared.topicKey,
							prepared.expiresAt,
							prepared.supersedesId,
							prepared.source,
						];

			const inserted = await query(cteSql, execParams);
			const duplicate = !inserted.rowCount;
			const resourceId = duplicate
				? ((
						await query(
							'SELECT id FROM user_memories WHERE user_id=$1 AND content_hash=$2',
							[userId, prepared.contentHash],
						)
					).rows[0]?.id as string)
				: (inserted.rows[0].id as string);
			if (!resourceId) throw new Error('memory effect result missing');
			return {
				resourceId,
				result: duplicate
					? { ok: true, duplicate: true, summary: '这条早记过了（去重跳过）' }
					: {
							ok: true,
							memory: {
								id: resourceId,
								kind: prepared.kind,
								content: prepared.content,
							},
							summary: `记下了（${prepared.kind}）`,
						},
			};
		});
	}
}
