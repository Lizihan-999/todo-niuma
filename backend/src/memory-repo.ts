import { randomUUID } from 'node:crypto';
import { withRetry } from './db.js';
import { escapeLike } from './sql-like.js';

/** 四期陪伴型 Agent 用户记忆仓储：复刻 KbRepo 模式（$N::vector 参数化、RETURNING 自检、用户隔离）。 */

type Row = Record<string, unknown>;

/** Postgres 唯一约束冲突错误码 */
const UNIQUE_VIOLATION = '23505';

function isUniqueViolation(err: unknown): boolean {
	return (
		typeof err === 'object' &&
		err !== null &&
		(err as { code?: string }).code === UNIQUE_VIOLATION
	);
}

/**
 * 向量字面量：数值全部来自自家 embedding API，落库前再逐一校验有限数值；
 * 以 '$N::vector' 参数化方式进入 tagged template（不做任何字符串拼接注入）。
 */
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

/** searchCandidates 返回的候选：附带余弦距离（0=相同、2=相反），阈值由上层管线决定 */
export interface MemoryCandidate extends UserMemory {
	distance: number;
}

/** create 的入库输入（id 由仓储生成） */
export interface MemoryInsertInput {
	kind: MemoryKind;
	content: string;
	contentHash: string;
	embedding: number[] | null;
	confidence?: number;
}

export interface MemoryCreateOutcome {
	memory?: UserMemory;
	/** true 表示 (user, content_hash) 唯一约束冲突（内容重复） */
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

export class MemoryRepo {
	/** 列表（倒序） */
	async list(userId: string, opts?: { limit?: number }): Promise<UserMemory[]> {
		const limit = opts?.limit ?? 50;
		const rows = (await withRetry(
			(sql) => sql`
			SELECT id, kind, content, confidence, created_at
			FROM user_memories WHERE user_id = ${userId}
			ORDER BY created_at DESC
			LIMIT ${limit}`,
		)) as Row[];
		return rows.map(toMemory);
	}

	/** 单条写入：RETURNING 自检（写后必须能读回），唯一冲突返回 { duplicate: true } */
	async create(userId: string, input: MemoryInsertInput): Promise<MemoryCreateOutcome> {
		const id = randomUUID();
		const vec = input.embedding !== null ? vectorLiteral(input.embedding) : null;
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
			if (rows.length === 0) throw new Error('memory: 写入后自检失败（RETURNING 为空）');
			return { memory: toMemory(rows[0]), duplicate: false };
		} catch (err) {
			if (isUniqueViolation(err)) return { duplicate: true };
			throw err;
		}
	}

	/** 删除：他人条目/不存在返回 false（路由据此 404） */
	async delete(userId: string, id: string): Promise<boolean> {
		const rows = (await withRetry(
			(sql) => sql`
			DELETE FROM user_memories WHERE id = ${id} AND user_id = ${userId} RETURNING id`,
		)) as Row[];
		return rows.length > 0;
	}

	/**
	 * 语义候选 top-n：余弦距离 <=> 升序，用户隔离在 SQL 层；跳过无向量条目。
	 * 不带距离阈值——阈值交给上层管线（记忆召回的取舍与知识库不同，不在仓储层一刀切）。
	 */
	async searchCandidates(
		userId: string,
		queryVec: number[],
		n: number,
	): Promise<MemoryCandidate[]> {
		const literal = vectorLiteral(queryVec);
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

	/** ILIKE 关键词兜底检索（整串 %q%，与 KbRepo.list 同款） */
	async keywordList(userId: string, q: string): Promise<UserMemory[]> {
		const pattern = `%${escapeLike(q.trim())}%`;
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
