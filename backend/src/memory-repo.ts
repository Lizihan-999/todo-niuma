import { randomUUID } from 'node:crypto';
import { withRetry } from './db.js';
import { escapeLike } from './sql-like.js';
import {
	prepareMemoryWrite,
	type ActiveMemoryRow,
	type MemoryPriority,
	type MemorySource,
	type MemoryStatus,
} from './ai/memory-governance.js';

/** 四期陪伴型 Agent 用户记忆仓储：复刻 KbRepo 模式（$N::vector 参数化、RETURNING 自检、用户隔离）。 */

type Row = Record<string, unknown>;

const UNIQUE_VIOLATION = '23505';

function isUniqueViolation(err: unknown): boolean {
	return (
		typeof err === 'object' &&
		err !== null &&
		(err as { code?: string }).code === UNIQUE_VIOLATION
	);
}

function isUndefinedColumnError(err: unknown): boolean {
	return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '42703';
}

function vectorLiteral(vec: number[]): string {
	if (vec.length === 0 || vec.some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
		throw new Error('memory: embedding 向量非法（空或含非有限数值）');
	}
	return `[${vec.join(',')}]`;
}

export type MemoryKind = 'fact' | 'preference' | 'observation' | 'recap';

export interface UserMemory {
	id: string;
	kind: MemoryKind;
	content: string;
	confidence: number | null;
	createdAt: string;
}

export interface GovernedUserMemory extends UserMemory {
	priority: MemoryPriority;
	status: MemoryStatus;
	topicKey: string | null;
	expiresAt: string | null;
	supersedesId: string | null;
	source: MemorySource;
}

export interface MemoryCandidate extends UserMemory {
	distance: number;
}

export interface MemoryInsertInput {
	kind: MemoryKind;
	content: string;
	contentHash: string;
	embedding: number[] | null;
	confidence?: number;
	source?: MemorySource;
	nowMs?: number;
}

export interface MemoryCreateOutcome {
	memory?: UserMemory;
	duplicate: boolean;
}

function toMemory(row: Row): UserMemory {
	return {
		id: row.id as string,
		kind: row.kind as MemoryKind,
		content: row.content as string,
		confidence: (row.confidence as number | null) ?? null,
		createdAt: new Date(row.created_at as string).toISOString(),
	};
}

function toGovernedMemory(row: Row): GovernedUserMemory {
	return {
		...toMemory(row),
		priority: (row.priority as MemoryPriority | undefined) ?? 'normal',
		status: (row.status as MemoryStatus | undefined) ?? 'active',
		topicKey: (row.topic_key as string | null | undefined) ?? null,
		expiresAt: row.expires_at ? new Date(row.expires_at as string).toISOString() : null,
		supersedesId: (row.supersedes_id as string | null | undefined) ?? null,
		source: (row.source as MemorySource | undefined) ?? 'agent',
	};
}

function toActiveRow(row: Row): ActiveMemoryRow {
	return {
		id: row.id as string,
		kind: row.kind as MemoryKind,
		content: row.content as string,
		contentHash: row.content_hash as string,
		priority: (row.priority as MemoryPriority | undefined) ?? 'normal',
		status: (row.status as MemoryStatus | undefined) ?? 'active',
		topicKey: (row.topic_key as string | null | undefined) ?? null,
		expiresAt: row.expires_at ? new Date(row.expires_at as string).toISOString() : null,
		source: (row.source as MemorySource | undefined) ?? 'agent',
	};
}

export class MemoryRepo {
	/** 列表（倒序；默认仅返回 active 且未过期条目，仅 exportUserData 等传 includeInactive: true） */
	async list(
		userId: string,
		opts?: { limit?: number; includeInactive?: boolean },
	): Promise<UserMemory[]> {
		const limit = opts?.limit ?? 50;
		const includeInactive = opts?.includeInactive === true;
		try {
			const rows = (await withRetry((sql) =>
				includeInactive
					? sql`
						SELECT id, kind, content, confidence, created_at
						FROM user_memories WHERE user_id = ${userId}
						ORDER BY created_at DESC
						LIMIT ${limit}`
					: sql`
						SELECT id, kind, content, confidence, created_at
						FROM user_memories
						WHERE user_id = ${userId}
							AND status = 'active'
							AND (expires_at IS NULL OR expires_at > now())
						ORDER BY created_at DESC
						LIMIT ${limit}`,
			)) as Row[];
			return rows.map(toMemory);
		} catch (err) {
			if (!isUndefinedColumnError(err)) throw err;
			const rows = (await withRetry(
				(sql) => sql`
				SELECT id, kind, content, confidence, created_at
				FROM user_memories WHERE user_id = ${userId}
				ORDER BY created_at DESC
				LIMIT ${limit}`,
			)) as Row[];
			return rows.map(toMemory);
		}
	}

	/** 返回含优先级/来源/失效时间等治理元数据的有效记忆（供 P2 预算装配） */
	async listActiveGoverned(userId: string, limit = 50): Promise<GovernedUserMemory[]> {
		try {
			const rows = (await withRetry(
				(sql) => sql`
				SELECT id, kind, content, confidence, priority, status, topic_key, expires_at, supersedes_id, source, created_at
				FROM user_memories
				WHERE user_id = ${userId}
					AND status = 'active'
					AND (expires_at IS NULL OR expires_at > now())
				ORDER BY CASE WHEN priority = 'hard' THEN 0 ELSE 1 END, created_at DESC
				LIMIT ${limit}`,
			)) as Row[];
			return rows.map(toGovernedMemory);
		} catch (err) {
			if (!isUndefinedColumnError(err)) throw err;
			const fallback = await this.list(userId, { limit, includeInactive: true });
			return fallback.map((m) => ({
				...m,
				priority: 'normal',
				status: 'active',
				topicKey: null,
				expiresAt: null,
				supersedesId: null,
				source: 'agent',
			}));
		}
	}

	/**
	 * 统一记忆治理写入：经 prepareMemoryWrite 提取实体级 topic_key/priority/expires_at，
	 * 再通过 withRetry() 单语句 CTE 原子替代冲突旧规则并支持已失效/已替代记录的安全重激活。
	 */
	async create(userId: string, input: MemoryInsertInput): Promise<MemoryCreateOutcome> {
		const id = randomUUID();
		const vec = input.embedding !== null ? vectorLiteral(input.embedding) : null;

		let activeRows: ActiveMemoryRow[] = [];
		let legacySchema = false;
		try {
			const rawActive = (await withRetry(
				(sql) => sql`
				SELECT id, kind, content, content_hash, priority, status, topic_key, expires_at, source
				FROM user_memories
				WHERE user_id = ${userId}
					AND status = 'active'
					AND (expires_at IS NULL OR expires_at > now())`,
			)) as Row[];
			activeRows = rawActive.map(toActiveRow);
		} catch (err) {
			if (!isUndefinedColumnError(err)) throw err;
			legacySchema = true;
		}

		if (legacySchema) {
			try {
				const rows = (await withRetry(
					(sql) => sql`
					INSERT INTO user_memories (id, user_id, kind, content, content_hash, embedding, confidence)
					VALUES (
						${id}, ${userId}, ${input.kind}, ${input.content}, ${input.contentHash},
						${vec}::vector, ${input.confidence ?? null}
					)
					RETURNING id, kind, content, confidence, created_at`,
				)) as Row[];
				if (rows.length === 0) return { duplicate: true };
				return { memory: toMemory(rows[0]), duplicate: false };
			} catch (err) {
				if (isUniqueViolation(err)) return { duplicate: true };
				throw err;
			}
		}

		const prepared = prepareMemoryWrite(
			{
				kind: input.kind,
				content: input.content,
				contentHash: input.contentHash,
				source: input.source,
				nowMs: input.nowMs,
			},
			activeRows,
		);

		try {
			const rows = (await withRetry((sql) => {
				if (prepared.supersedesIds.length > 0) {
					return sql`
						WITH upserted AS (
							INSERT INTO user_memories (
								id, user_id, kind, content, content_hash, embedding, confidence,
								priority, status, topic_key, expires_at, supersedes_id, source
							)
							VALUES (
								${id}, ${userId}, ${prepared.kind}, ${prepared.content}, ${prepared.contentHash},
								${vec}::vector, ${input.confidence ?? null},
								${prepared.priority}, 'active', ${prepared.topicKey},
								${prepared.expiresAt}::timestamptz, ${prepared.supersedesId}::uuid, ${prepared.source}
							)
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
							RETURNING id, kind, content, confidence, created_at
						), superseded AS (
							UPDATE user_memories
							SET status = 'superseded'
							WHERE user_id = ${userId}
								AND status = 'active'
								AND content_hash <> ${prepared.contentHash}
								AND id = ANY(${prepared.supersedesIds}::uuid[])
								AND EXISTS (SELECT 1 FROM upserted)
							RETURNING id
						)
						SELECT id, kind, content, confidence, created_at FROM upserted`;
				}
				return sql`
					INSERT INTO user_memories (
						id, user_id, kind, content, content_hash, embedding, confidence,
						priority, status, topic_key, expires_at, supersedes_id, source
					)
					VALUES (
						${id}, ${userId}, ${prepared.kind}, ${prepared.content}, ${prepared.contentHash},
						${vec}::vector, ${input.confidence ?? null},
						${prepared.priority}, 'active', ${prepared.topicKey},
						${prepared.expiresAt}::timestamptz, ${prepared.supersedesId}::uuid, ${prepared.source}
					)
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
					RETURNING id, kind, content, confidence, created_at`;
			})) as Row[];
			if (rows.length === 0) return { duplicate: true };
			return { memory: toMemory(rows[0]), duplicate: false };
		} catch (err) {
			if (isUniqueViolation(err)) return { duplicate: true };
			throw err;
		}
	}

	/** 硬删除：确保删除后后续可无死锁重新写入同内容 */
	async delete(userId: string, id: string): Promise<boolean> {
		const rows = (await withRetry(
			(sql) => sql`
			DELETE FROM user_memories WHERE id = ${id} AND user_id = ${userId} RETURNING id`,
		)) as Row[];
		return rows.length > 0;
	}

	async searchCandidates(
		userId: string,
		queryVec: number[],
		n: number,
	): Promise<MemoryCandidate[]> {
		const literal = vectorLiteral(queryVec);
		try {
			const rows = (await withRetry(
				(sql) => sql`
				SELECT id, kind, content, confidence, created_at,
					(embedding <=> ${literal}::vector)::float8 AS distance
				FROM user_memories
				WHERE user_id = ${userId}
					AND status = 'active'
					AND (expires_at IS NULL OR expires_at > now())
					AND embedding IS NOT NULL
				ORDER BY embedding <=> ${literal}::vector
				LIMIT ${n}`,
			)) as Row[];
			return rows.map((row) => ({ ...toMemory(row), distance: row.distance as number }));
		} catch (err) {
			if (!isUndefinedColumnError(err)) throw err;
			const rows = (await withRetry(
				(sql) => sql`
				SELECT id, kind, content, confidence, created_at,
					(embedding <=> ${literal}::vector)::float8 AS distance
				FROM user_memories
				WHERE user_id = ${userId} AND embedding IS NOT NULL
				ORDER BY embedding <=> ${literal}::vector
				LIMIT ${n}`,
			)) as Row[];
			return rows.map((row) => ({ ...toMemory(row), distance: row.distance as number }));
		}
	}

	async keywordList(userId: string, q: string): Promise<UserMemory[]> {
		const pattern = `%${escapeLike(q.trim())}%`;
		try {
			const rows = (await withRetry(
				(sql) => sql`
				SELECT id, kind, content, confidence, created_at
				FROM user_memories
				WHERE user_id = ${userId}
					AND status = 'active'
					AND (expires_at IS NULL OR expires_at > now())
					AND content ILIKE ${pattern} ESCAPE '\\'
				ORDER BY created_at DESC
				LIMIT 50`,
			)) as Row[];
			return rows.map(toMemory);
		} catch (err) {
			if (!isUndefinedColumnError(err)) throw err;
			const rows = (await withRetry(
				(sql) => sql`
				SELECT id, kind, content, confidence, created_at
				FROM user_memories
				WHERE user_id = ${userId} AND content ILIKE ${pattern} ESCAPE '\\'
				ORDER BY created_at DESC
				LIMIT 50`,
			)) as Row[];
			return rows.map(toMemory);
		}
	}
}
