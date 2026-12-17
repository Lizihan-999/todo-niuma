import { createHash, randomUUID } from 'node:crypto';
import type { AgentResult } from '../agent/loop.js';
import { runtimePool } from '../db/pg-pool.js';
import type pg from 'pg';

export type TurnStatus = 'running' | 'failed' | 'completed' | 'outcome_unknown';
export interface TurnView {
	clientTurnId: string;
	sessionId: string | null;
	status: TurnStatus;
	result: {
		sessionId: string;
		reply: string;
		toolTrace: AgentResult['toolTrace'];
		usage: AgentResult['usageSum'] & { model: string };
	} | null;
	errorCode: string | null;
}

type Row = Record<string, unknown>;
function view(row: Row): TurnView {
	return {
		clientTurnId: row.client_turn_id as string,
		sessionId: (row.session_id as string | null) ?? null,
		status: row.status as TurnStatus,
		result: (row.result as TurnView['result']) ?? null,
		errorCode: (row.error_code as string | null) ?? null,
	};
}

export function turnRequestHash(input: {
	message: string;
	sessionId?: string;
	model?: string;
}): string {
	return createHash('sha256')
		.update(JSON.stringify([input.message, input.sessionId ?? null, input.model ?? null]))
		.digest('hex');
}

export class ChatTurnRepo {
	constructor(readonly db: pg.Pool = runtimePool()) {}

	async claim(
		userId: string,
		clientTurnId: string,
		requestHash: string,
	): Promise<{ fresh: boolean; turn: TurnView; runId: string }> {
		const runId = randomUUID();
		const inserted = await this.db.query(
			`INSERT INTO chat_turns (id,user_id,client_turn_id,request_hash,status,lease_token,lease_expires_at)
			 VALUES ($1,$2,$3,$4,'running',$5,now()+interval '6 minutes')
			 ON CONFLICT (user_id,client_turn_id) DO NOTHING RETURNING *`,
			[runId, userId, clientTurnId, requestHash, runId],
		);
		const fresh = !!inserted.rowCount;
		if (fresh)
			await this.db
				.query(
					"INSERT INTO chat_step_events (run_id,step,status) VALUES ($1,'claim','ok')",
					[runId],
				)
				.catch(() => undefined);
		const row = fresh
			? inserted.rows[0]
			: (
					await this.db.query(
						'SELECT * FROM chat_turns WHERE user_id=$1 AND client_turn_id=$2',
						[userId, clientTurnId],
					)
				).rows[0];
		if (!row) throw new Error('chat turn claim lost');
		if (row.request_hash !== requestHash)
			throw Object.assign(new Error('同一回合 ID 携带了不同内容'), {
				status: 409,
				code: 'TURN_ID_CONFLICT',
			});
		const turn = await this.normalize(row);
		return { fresh, turn, runId: row.id as string };
	}

	async get(userId: string, clientTurnId: string): Promise<TurnView | null> {
		const { rows } = await this.db.query(
			'SELECT * FROM chat_turns WHERE user_id=$1 AND client_turn_id=$2',
			[userId, clientTurnId],
		);
		return rows[0] ? this.normalize(rows[0]) : null;
	}

	private async normalize(row: Row): Promise<TurnView> {
		if (
			row.status === 'running' &&
			new Date(row.lease_expires_at as string).getTime() <= Date.now()
		) {
			const { rows } = await this.db.query(
				`UPDATE chat_turns SET status='outcome_unknown',updated_at=now(),error_code='TURN_OUTCOME_UNKNOWN'
				 WHERE id=$1 AND status='running' AND lease_expires_at<=now() RETURNING *`,
				[row.id],
			);
			if (rows[0]) return view(rows[0]);
			const current = await this.db.query('SELECT * FROM chat_turns WHERE id=$1', [row.id]);
			return view(current.rows[0]);
		}
		return view(row);
	}

	async attachSession(runId: string, userId: string, sessionId: string): Promise<void> {
		await this.db.query(
			"UPDATE chat_turns SET session_id=$3,updated_at=now() WHERE id=$1 AND user_id=$2 AND status='running'",
			[runId, userId, sessionId],
		);
	}

	async finish(
		runId: string,
		userId: string,
		sessionId: string,
		result: AgentResult,
	): Promise<TurnView> {
		const response: NonNullable<TurnView['result']> = {
			sessionId,
			reply: result.reply,
			toolTrace: result.toolTrace,
			usage: { ...result.usageSum, model: result.finalModel },
		};
		const client = await this.db.connect();
		let attemptedCommit = false;
		try {
			await client.query('BEGIN');
			const lock = await client.query(
				'SELECT * FROM chat_turns WHERE id=$1 AND user_id=$2 FOR UPDATE',
				[runId, userId],
			);
			const row = lock.rows[0];
			const leaseExpired =
				row?.lease_expires_at != null &&
				new Date(row.lease_expires_at as string).getTime() < Date.now();
			if (!row || row.status !== 'running' || leaseExpired)
				throw Object.assign(new Error('回合执行权失效'), {
					status: 409,
					code: 'TURN_OUTCOME_UNKNOWN',
				});
			for (const entry of result.toolTrace) {
				await client.query(
					`INSERT INTO chat_messages (id,session_id,role,content) VALUES ($1,$2,'tool',$3)`,
					[randomUUID(), sessionId, JSON.stringify(entry)],
				);
			}
			await client.query(
				`INSERT INTO chat_messages (id,session_id,role,content,tool_calls,tokens_in,tokens_out,usage_details)
				 VALUES ($1,$2,'assistant',$3,$4::jsonb,$5,$6,$7::jsonb)`,
				[
					randomUUID(),
					sessionId,
					result.reply,
					result.toolTrace.length ? JSON.stringify(result.toolTrace) : null,
					result.usageSum.prompt_tokens,
					result.usageSum.completion_tokens,
					JSON.stringify(result.usageSum),
				],
			);
			await client.query(
				'UPDATE chat_sessions SET msg_count=msg_count+$2,last_active_at=now() WHERE id=$1',
				[sessionId, result.toolTrace.length + 1],
			);
			const updated = await client.query(
				`UPDATE chat_turns SET status='completed',result=$2::jsonb,session_id=$3,
				 lease_token=NULL,lease_expires_at=NULL,updated_at=now()
				 WHERE id=$1 RETURNING *`,
				[runId, JSON.stringify(response), sessionId],
			);
			await client.query(
				"INSERT INTO chat_step_events (run_id,step,status,model,tokens_in,tokens_out) VALUES ($1,'persist','ok',$2,$3,$4)",
				[
					runId,
					result.finalModel,
					result.usageSum.prompt_tokens,
					result.usageSum.completion_tokens,
				],
			);
			attemptedCommit = true;
			await client.query('COMMIT');
			return view(updated.rows[0]);
		} catch (error) {
			await client.query('ROLLBACK').catch(() => undefined);
			if (attemptedCommit) {
				const { rows } = await this.db
					.query('SELECT * FROM chat_turns WHERE id=$1 AND user_id=$2', [runId, userId])
					.catch(() => ({ rows: [] as Row[] }));
				if (rows[0]?.status === 'completed') return view(rows[0]);
				throw Object.assign(new Error('回合提交结果无法核实，请查询状态'), {
					code: 'TURN_OUTCOME_UNKNOWN',
				});
			}
			throw error;
		} finally {
			client.release();
		}
	}

	async fail(runId: string, code: string): Promise<void> {
		const updated = await this.db.query(
			"UPDATE chat_turns SET status='failed',error_code=$2,updated_at=now(),lease_token=NULL,lease_expires_at=NULL WHERE id=$1 AND status='running'",
			[runId, code],
		);
		if (updated.rowCount)
			await this.db.query(
				"INSERT INTO chat_step_events (run_id,step,status,error_code) VALUES ($1,'turn','failed',$2)",
				[runId, code],
			);
	}

	async markUnknown(runId: string): Promise<void> {
		await this.db.query(
			"UPDATE chat_turns SET status='outcome_unknown',error_code='TURN_OUTCOME_UNKNOWN',updated_at=now(),lease_token=NULL,lease_expires_at=NULL WHERE id=$1 AND status='running'",
			[runId],
		);
	}
}
