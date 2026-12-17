import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { runtimePool } from '../db/pg-pool.js';
import type { ApprovedPlanItem, PlanItem, PlanRun, PlanStatus, PlanView } from './types.js';

export const planPool = runtimePool;

let writeFaultHook: ((runId: string, itemId: string) => void) | null = null;

/** Test-only fault-injection seam invoked inside writeTask after commit; restore to null in finally. */
export function setPlanWriteFaultForTests(
	hook?: ((runId: string, itemId: string) => void) | null,
): void {
	writeFaultHook = hook ?? null;
}

type RunRow = Record<string, unknown>;
function mapRun(r: RunRow): PlanRun {
	return {
		id: r.id as string,
		userId: r.user_id as string,
		sessionId: (r.session_id as string | null) ?? null,
		requestHash: r.request_hash as string,
		goal: r.goal as string,
		model: r.model as string,
		kind: (r.kind as 'goal' | 'weekly_legacy') ?? 'weekly_legacy',
		weekStart: (r.week_start as string | null) ?? null,
		targetDate: (r.target_date as string | null) ?? null,
		draftVersion: (r.draft_version as number | null) ?? 1,
		status: r.status as PlanStatus,
		draft: (r.draft as PlanItem[] | null) ?? null,
		approved: (r.approved as ApprovedPlanItem[] | null) ?? null,
		leaseToken: (r.lease_token as string | null) ?? null,
		leaseExpiresAt: (r.lease_expires_at as Date | null) ?? null,
		errorCode: (r.error_code as string | null) ?? null,
		errorMessage: (r.error_message as string | null) ?? null,
		createdAt: (r.created_at as Date).toISOString(),
		updatedAt: (r.updated_at as Date).toISOString(),
	};
}

export class PlanRepo {
	constructor(readonly db: pg.Pool = planPool()) {}

	async get(userId: string, runId: string): Promise<PlanRun | null> {
		const { rows } = await this.db.query('SELECT * FROM plan_runs WHERE id=$1 AND user_id=$2', [
			runId,
			userId,
		]);
		return rows[0] ? mapRun(rows[0]) : null;
	}

	async list(userId: string, sessionId?: string): Promise<PlanRun[]> {
		const { rows } = await this.db.query(
			`SELECT * FROM plan_runs WHERE user_id=$1 AND ($2::uuid IS NULL OR session_id=$2)
			 ORDER BY created_at DESC LIMIT 30`,
			[userId, sessionId ?? null],
		);
		return rows.map(mapRun);
	}

	async create(input: {
		runId: string;
		userId: string;
		sessionId?: string;
		requestHash: string;
		goal: string;
		model: string;
		kind?: 'goal' | 'weekly_legacy';
		weekStart?: string | null;
		targetDate?: string;
	}): Promise<PlanRun> {
		const client = await this.db.connect();
		try {
			await client.query('BEGIN');
			const previous = await client.query('SELECT * FROM plan_runs WHERE id=$1 FOR UPDATE', [
				input.runId,
			]);
			if (previous.rows[0]) {
				const existing = mapRun(previous.rows[0]);
				if (existing.userId !== input.userId || existing.requestHash !== input.requestHash)
					throw Object.assign(new Error('相同计划 ID 携带了不同内容'), {
						status: 409,
						code: 'RUN_ID_CONFLICT',
					});
				await client.query('COMMIT');
				return existing;
			}
			const sessionId = input.sessionId ?? input.runId;
			if (input.sessionId) {
				const owner = await client.query(
					'SELECT id FROM chat_sessions WHERE id=$1 AND user_id=$2',
					[sessionId, input.userId],
				);
				if (!owner.rowCount) throw Object.assign(new Error('会话不存在'), { status: 404 });
			} else {
				await client.query(
					'INSERT INTO chat_sessions (id,user_id,title) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING',
					[sessionId, input.userId, input.goal.slice(0, 40)],
				);
				const sessionOwner = await client.query(
					'SELECT user_id FROM chat_sessions WHERE id=$1',
					[sessionId],
				);
				if (!sessionOwner.rows[0] || sessionOwner.rows[0].user_id !== input.userId) {
					throw Object.assign(new Error('计划 ID 与其他会话冲突'), {
						status: 409,
						code: 'RUN_ID_CONFLICT',
					});
				}
			}
			await client.query(
				`INSERT INTO plan_runs (id,user_id,session_id,request_hash,goal,model,week_start,kind,target_date,draft_version,status)
				 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'generating') ON CONFLICT (id) DO NOTHING`,
				[
					input.runId,
					input.userId,
					sessionId,
					input.requestHash,
					input.goal,
					input.model,
					input.weekStart ?? null,
					input.kind ?? 'weekly_legacy',
					input.targetDate ?? null,
					input.kind === 'goal' ? 2 : 1,
				],
			);
			const { rows } = await client.query('SELECT * FROM plan_runs WHERE id=$1', [
				input.runId,
			]);
			if (!rows[0] || rows[0].user_id !== input.userId)
				throw Object.assign(new Error('计划 ID 已被使用'), {
					status: 409,
					code: 'RUN_ID_CONFLICT',
				});
			const run = mapRun(rows[0]);
			if (run.requestHash !== input.requestHash)
				throw Object.assign(new Error('相同计划 ID 携带了不同内容'), {
					status: 409,
					code: 'RUN_ID_CONFLICT',
				});
			await client.query('COMMIT');
			return run;
		} catch (error) {
			await client.query('ROLLBACK');
			throw error;
		} finally {
			client.release();
		}
	}

	async claim(
		runId: string,
		statuses: PlanStatus[],
		allowFailed = false,
	): Promise<string | null> {
		const token = randomUUID();
		const { rows } = await this.db.query(
			`UPDATE plan_runs SET lease_token=$2, lease_expires_at=now()+interval '60 seconds',
			 status=CASE WHEN status='failed' AND $4 THEN CASE WHEN approved IS NULL THEN 'generating' ELSE 'executing' END ELSE status END,
			 error_code=NULL, error_message=NULL, updated_at=now()
			 WHERE id=$1 AND status=ANY($3::text[]) AND (lease_token IS NULL OR lease_expires_at<now())
			 RETURNING id`,
			[runId, token, statuses, allowFailed],
		);
		return rows.length ? token : null;
	}

	async renew(runId: string, token: string): Promise<boolean> {
		const { rowCount } = await this.db.query(
			"UPDATE plan_runs SET lease_expires_at=now()+interval '60 seconds' WHERE id=$1 AND lease_token=$2 AND lease_expires_at>clock_timestamp() RETURNING id",
			[runId, token],
		);
		return !!rowCount;
	}

	async release(runId: string, token: string): Promise<void> {
		await this.db.query(
			'UPDATE plan_runs SET lease_token=NULL,lease_expires_at=NULL WHERE id=$1 AND lease_token=$2',
			[runId, token],
		);
	}

	async markDraft(runId: string, token: string, draft: PlanItem[]): Promise<void> {
		await this.db.query(
			"UPDATE plan_runs SET status='awaiting_approval',draft=$3::jsonb,updated_at=now() WHERE id=$1 AND lease_token=$2 AND status='generating'",
			[runId, token, JSON.stringify(draft)],
		);
	}

	async decide(
		userId: string,
		runId: string,
		decision: 'approve' | 'reject',
		approved?: ApprovedPlanItem[],
	): Promise<string | null> {
		const client = await this.db.connect();
		try {
			await client.query('BEGIN');
			const { rows } = await client.query(
				'SELECT * FROM plan_runs WHERE id=$1 AND user_id=$2 FOR UPDATE',
				[runId, userId],
			);
			if (!rows[0]) throw Object.assign(new Error('计划不存在'), { status: 404 });
			const run = mapRun(rows[0]);
			if (run.status !== 'awaiting_approval')
				throw Object.assign(new Error('计划已处理'), {
					status: 409,
					code: 'PLAN_ALREADY_DECIDED',
				});
			if (decision === 'reject') {
				await client.query(
					"UPDATE plan_runs SET status='rejected',updated_at=now() WHERE id=$1",
					[runId],
				);
				await client.query('COMMIT');
				return null;
			}
			const token = randomUUID();
			await client.query(
				`UPDATE plan_runs SET approved=$2::jsonb,status='executing',lease_token=$3,
				 lease_expires_at=now()+interval '60 seconds',updated_at=now() WHERE id=$1`,
				[runId, JSON.stringify(approved), token],
			);
			await client.query('COMMIT');
			return token;
		} catch (error) {
			await client.query('ROLLBACK');
			throw error;
		} finally {
			client.release();
		}
	}

	async markCompleted(runId: string, token: string): Promise<void> {
		await this.db.query(
			"UPDATE plan_runs SET status='completed',updated_at=now() WHERE id=$1 AND lease_token=$2",
			[runId, token],
		);
	}

	async markFailed(runId: string, token: string, code: string, message: string): Promise<void> {
		await this.db.query(
			"UPDATE plan_runs SET status='failed',error_code=$3,error_message=$4,updated_at=now() WHERE id=$1 AND lease_token=$2",
			[runId, token, code, message.slice(0, 300)],
		);
	}

	async event(
		runId: string,
		step: string,
		status: string,
		durationMs: number,
		model?: string,
		errorCode?: string,
		tokensIn?: number,
		tokensOut?: number,
	): Promise<void> {
		await this.db.query(
			'INSERT INTO plan_step_events (run_id,step,status,duration_ms,model,error_code,tokens_in,tokens_out) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
			[
				runId,
				step,
				status,
				durationMs,
				model ?? null,
				errorCode ?? null,
				tokensIn ?? null,
				tokensOut ?? null,
			],
		);
	}

	async writeTask(run: PlanRun, token: string, item: ApprovedPlanItem): Promise<void> {
		const client = await this.db.connect();
		try {
			await client.query('BEGIN');
			const lock = await client.query(
				'SELECT lease_token, lease_expires_at > clock_timestamp() AS live FROM plan_runs WHERE id=$1 FOR UPDATE',
				[run.id],
			);
			if (lock.rows[0]?.lease_token !== token || lock.rows[0]?.live !== true)
				throw Object.assign(new Error('执行权已失效'), { code: 'PLAN_LEASE_LOST' });
			const existing = await client.query(
				'SELECT task_id FROM plan_task_effects WHERE run_id=$1 AND item_id=$2',
				[run.id, item.id],
			);
			if (!existing.rowCount) {
				const inserted = await client.query(
					`INSERT INTO tasks (id,user_id,title,description,completed,priority,recurrence,due_date,tag_ids)
				 VALUES ($1,$2,$3,$4,false,$5,'once',$6,'{}') ON CONFLICT (id) DO NOTHING RETURNING id`,
					[
						item.taskId,
						run.userId,
						item.title,
						item.description ?? null,
						item.priority,
						item.dueDate ?? null,
					],
				);
				if (!inserted.rowCount)
					throw Object.assign(new Error('任务 ID 已被其他记录占用'), {
						code: 'PLAN_TASK_ID_CONFLICT',
					});
				await client.query(
					'INSERT INTO plan_task_effects (run_id,item_id,task_id) VALUES ($1,$2,$3) ON CONFLICT (run_id,item_id) DO NOTHING',
					[run.id, item.id, item.taskId],
				);
			}
			await client.query('COMMIT');
			if (writeFaultHook) {
				writeFaultHook(run.id, item.id);
			}
		} catch (error) {
			await client.query('ROLLBACK');
			throw error;
		} finally {
			client.release();
		}
	}

	async taskIds(runId: string): Promise<string[]> {
		const { rows } = await this.db.query(
			`SELECT e.task_id FROM plan_task_effects e
			 JOIN plan_runs r ON r.id=e.run_id
			 JOIN tasks t ON t.id=e.task_id AND t.user_id=r.user_id
			 WHERE e.run_id=$1 ORDER BY e.created_at`,
			[runId],
		);
		return rows.map((r) => r.task_id as string);
	}

	async view(run: PlanRun): Promise<PlanView> {
		const [single] = await this.views([run]);
		return single;
	}

	async views(runs: PlanRun[]): Promise<PlanView[]> {
		if (runs.length === 0) return [];
		const runIds = runs.map((r) => r.id);
		const userId = runs[0].userId;
		const { rows } = await this.db.query(
			`SELECT e.run_id, e.item_id, e.task_id, t.completed
			 FROM plan_task_effects e
			 INNER JOIN plan_runs r ON r.id = e.run_id
			 LEFT JOIN tasks t ON t.id = e.task_id AND t.user_id = r.user_id
			 WHERE e.run_id = ANY($1::uuid[]) AND r.user_id = $2
			 ORDER BY e.created_at`,
			[runIds, userId],
		);
		const byRun = new Map<
			string,
			Array<{ item_id: string; task_id: string; completed: boolean | null }>
		>();
		for (const row of rows) {
			const rid = row.run_id as string;
			const list = byRun.get(rid) ?? [];
			list.push({
				item_id: row.item_id as string,
				task_id: row.task_id as string,
				completed: (row.completed as boolean | null) ?? null,
			});
			byRun.set(rid, list);
		}
		return runs.map((run) => {
			const runRows = byRun.get(run.id) ?? [];
			const byItem = new Map(runRows.map((row) => [row.item_id, row]));
			const progress = (run.approved ?? []).map((item) => {
				const row = byItem.get(item.id);
				return {
					itemId: item.id,
					taskId: item.taskId,
					phaseId: item.phaseId ?? null,
					created: !!row,
					completed: row?.completed === true,
					missing: !!row && row.completed === null,
				};
			});
			const createdTaskIds = runRows
				.filter((row) => row.completed !== null)
				.map((row) => row.task_id);
			return {
				runId: run.id,
				kind: run.kind,
				sessionId: run.sessionId,
				goal: run.goal,
				model: run.model,
				weekStart: run.weekStart,
				targetDate: run.targetDate,
				draftVersion: run.draftVersion,
				progress,
				status: run.status,
				draft: run.draft,
				approved: run.approved,
				createdTaskIds,
				leaseExpiresAt: run.leaseExpiresAt?.toISOString() ?? null,
				errorCode: run.errorCode,
				errorMessage: run.errorMessage,
				createdAt: run.createdAt,
				updatedAt: run.updatedAt,
			};
		});
	}
}
