import { randomUUID } from 'node:crypto';
import type { KbItem, KbSource } from '@todo/shared';
import { withRetry } from './db.js';

/** 三期个人知识库仓储：独立于 TodoRepo，直连 Neon（tagged template，参数安全）。 */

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
		throw new Error('kb: embedding 向量非法（空或含非有限数值）');
	}
	return `[${vec.join(',')}]`;
}

function toItem(row: Row): KbItem {
	const item: KbItem = {
		id: row.id as string,
		content: row.content as string,
		source: row.source as KbSource,
		createdAt: new Date(row.created_at as string).toISOString(),
	};
	if (row.title !== null && row.title !== undefined) item.title = row.title as string;
	if (row.source_ref !== null && row.source_ref !== undefined)
		item.sourceRef = row.source_ref as string;
	return item;
}

/** create/createBatch 的入库输入（id 由仓储生成） */
export interface KbInsertInput {
	title?: string;
	content: string;
	source: KbSource;
	sourceRef?: string;
	contentHash: string;
	embedding: number[] | null;
}

export interface KbCreateOutcome {
	item?: KbItem;
	/** true 表示 (user, content_hash) 唯一约束冲突（内容重复） */
	duplicate: boolean;
}

export class KbRepo {
	/** 列表（倒序）；q 为 ILIKE 关键词兜底检索（语义检索由路由层组合） */
	async list(userId: string, opts?: { q?: string }): Promise<KbItem[]> {
		const q = opts?.q?.trim();
		if (q) {
			const pattern = `%${q}%`;
			const rows = (await withRetry(
				(sql) => sql`
				SELECT id, title, content, source, source_ref, created_at
				FROM kb_items
				WHERE user_id = ${userId} AND (title ILIKE ${pattern} OR content ILIKE ${pattern})
				ORDER BY created_at DESC`,
			)) as Row[];
			return rows.map(toItem);
		}
		const rows = (await withRetry(
			(sql) => sql`
			SELECT id, title, content, source, source_ref, created_at
			FROM kb_items WHERE user_id = ${userId}
			ORDER BY created_at DESC`,
		)) as Row[];
		return rows.map(toItem);
	}

	/** 单条写入：RETURNING 自检（写后必须能读回），唯一冲突返回 { duplicate: true } */
	async create(userId: string, input: KbInsertInput): Promise<KbCreateOutcome> {
		const id = randomUUID();
		const vec = input.embedding !== null ? vectorLiteral(input.embedding) : null;
		try {
			const rows = (await withRetry(
				(sql) => sql`
				INSERT INTO kb_items (id, user_id, title, content, source, source_ref, content_hash, embedding)
				VALUES (
					${id}, ${userId}, ${input.title ?? null}, ${input.content}, ${input.source},
					${input.sourceRef ?? null}, ${input.contentHash}, ${vec}::vector
				)
				RETURNING id, title, content, source, source_ref, created_at`,
			)) as Row[];
			if (rows.length === 0) throw new Error('kb: 写入后自检失败（RETURNING 为空）');
			return { item: toItem(rows[0]), duplicate: false };
		} catch (err) {
			if (isUniqueViolation(err)) return { duplicate: true };
			throw err;
		}
	}

	/**
	 * 批量写入（≤20 条，路由层已逐条校验并算好配额）：逐条循环以精确跳过唯一冲突条目。
	 * 返回实际落库条目（原序）与因内容重复被跳过的条数。
	 */
	async createBatch(
		userId: string,
		inputs: KbInsertInput[],
	): Promise<{ items: KbItem[]; deduped: number }> {
		const items: KbItem[] = [];
		let deduped = 0;
		for (const input of inputs) {
			const outcome = await this.create(userId, input);
			if (outcome.duplicate) {
				deduped += 1;
			} else if (outcome.item) {
				items.push(outcome.item);
			}
		}
		return { items, deduped };
	}

	/** 删除：他人条目/不存在返回 false（路由据此 404） */
	async delete(userId: string, id: string): Promise<boolean> {
		const rows = (await withRetry(
			(sql) => sql`
			DELETE FROM kb_items WHERE id = ${id} AND user_id = ${userId} RETURNING id`,
		)) as Row[];
		return rows.length > 0;
	}

	/** 语义检索 top-k：余弦距离 <=>，用户隔离在 SQL 层；跳过无向量条目 */
	async searchTopK(userId: string, queryVec: number[], k: number): Promise<KbItem[]> {
		const literal = vectorLiteral(queryVec);
		const rows = (await withRetry(
			(sql) => sql`
			SELECT id, title, content, source, source_ref, created_at
			FROM kb_items
			WHERE user_id = ${userId} AND embedding IS NOT NULL
			ORDER BY embedding <=> ${literal}::vector
			LIMIT ${k}`,
		)) as Row[];
		return rows.map(toItem);
	}

	/** 当前条目数（配额用） */
	async count(userId: string): Promise<number> {
		const rows = (await withRetry(
			(sql) => sql`
			SELECT count(*)::int AS n FROM kb_items WHERE user_id = ${userId}`,
		)) as Array<{ n: number }>;
		return rows[0]?.n ?? 0;
	}
}
