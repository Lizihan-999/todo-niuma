import { randomUUID } from 'node:crypto';
import type { KbItem, KbSource } from '@todo/shared';
import { withRetry } from './db.js';
import { escapeLike } from './sql-like.js';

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
 * 语义检索余弦距离上限（修复(p3) 缺陷②：只取 top-k 无距离下限时，
 * 库内条目 ≤ k 会让任意无关查询全量召回）。
 * 余弦距离 0=相同、2=相反；0.6 为保守截断：
 * - 无关查询（如"明天去火星种土豆"搜周报条目）距离普遍 > 0.6，被挡在门外；
 * - 语义相关但措辞松散的查询通常 < 0.6，不误杀。
 * 调参方向：误杀明显 → 放宽至 0.7~0.8；无关召回仍多 → 收紧至 0.4~0.5。
 * C7 起该阈值只服务 /api/kb/items?q= UI 语义搜索（searchTopK）；RAG 注入改走 ai/hybrid.ts 的 HYBRID_DIST_MAX 单一真相源。
 */
const KB_DIST_MAX = 0.6;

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

/** C7：searchCandidates 返回的候选（附带余弦距离，阈值交上层 hybrid 管线，与 memory-repo 对称） */
export interface KbCandidate extends KbItem {
	distance: number;
}

export class KbRepo {
	/** 列表（倒序）；q 为 ILIKE 关键词兜底检索（语义检索由路由层组合） */
	async list(userId: string, opts?: { q?: string }): Promise<KbItem[]> {
		const q = opts?.q?.trim();
		if (q) {
			const pattern = `%${escapeLike(q)}%`;
			const rows = (await withRetry(
				(sql) => sql`
				SELECT id, title, content, source, source_ref, created_at
				FROM kb_items
				WHERE user_id = ${userId} AND (title ILIKE ${pattern} ESCAPE '\\' OR content ILIKE ${pattern} ESCAPE '\\')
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
	 * 批量写入（≤20 条，路由层已逐条校验并算好配额）。
	 * 修复(p3) 原子性：单语句多值 INSERT + ON CONFLICT DO NOTHING 一次提交，
	 * 替代原逐条循环（中段非 23505 错误会让前几条已提交却整体返回 500，客户端不知部分结果）。
	 * 冲突/重复条目由「输入条数 − RETURNING 条数」得出；结果按 content_hash 回映射保持输入原序。
	 * 向量字面量沿用既有 vectorLiteral 走 '$N::vector' 参数化，全程无字符串拼接。
	 */
	async createBatch(
		userId: string,
		inputs: KbInsertInput[],
	): Promise<{ items: KbItem[]; deduped: number }> {
		if (inputs.length === 0) return { items: [], deduped: 0 };
		const ids = inputs.map(() => randomUUID());
		const rows = (await withRetry((sql) => {
			// 嵌套模板片段由驱动递归合并参数（toParameterizedQuery），无需字符串拼接；
			// 驱动不支持片段数组插值，故顺序两两组合成单个 VALUES 片段（≤20 条，嵌套深度有限）
			const tuples = inputs.map((input, i) => {
				const vec = input.embedding !== null ? vectorLiteral(input.embedding) : null;
				return sql`(${ids[i]}, ${userId}, ${input.title ?? null}, ${input.content}, ${input.source}, ${input.sourceRef ?? null}, ${input.contentHash}, ${vec}::vector)`;
			});
			let values = tuples[0];
			for (let i = 1; i < tuples.length; i += 1) {
				values = sql`${values}, ${tuples[i]}`;
			}
			return sql`
				INSERT INTO kb_items (id, user_id, title, content, source, source_ref, content_hash, embedding)
				VALUES ${values}
				ON CONFLICT (user_id, content_hash) DO NOTHING
				RETURNING id, title, content, source, source_ref, content_hash, created_at`;
		})) as Row[];

		// RETURNING 只含实际落库行（冲突条目被 DO NOTHING 跳过）；按 content_hash 回映射，保持输入原序
		const rowByHash = new Map(rows.map((r) => [r.content_hash as string, r]));
		const items: KbItem[] = [];
		const seenHashes = new Set<string>();
		for (const input of inputs) {
			// 同批内重复哈希：库端同样只落一行，这里只映射一次，多余计入 deduped
			if (seenHashes.has(input.contentHash)) continue;
			seenHashes.add(input.contentHash);
			const row = rowByHash.get(input.contentHash);
			if (row) items.push(toItem(row));
		}
		return { items, deduped: inputs.length - items.length };
	}

	/** 删除：他人条目/不存在返回 false（路由据此 404） */
	async delete(userId: string, id: string): Promise<boolean> {
		const rows = (await withRetry(
			(sql) => sql`
			DELETE FROM kb_items WHERE id = ${id} AND user_id = ${userId} RETURNING id`,
		)) as Row[];
		return rows.length > 0;
	}

	/** UI 语义搜索 top-k（routes/kb.ts ?q= 用）：余弦距离 <=> 并按 KB_DIST_MAX 截断，用户隔离在 SQL 层；跳过无向量条目。RAG 注入不走此方法（C7 改用 searchCandidates + HYBRID_DIST_MAX）。 */
	async searchTopK(userId: string, queryVec: number[], k: number): Promise<KbItem[]> {
		const literal = vectorLiteral(queryVec);
		const rows = (await withRetry(
			(sql) => sql`
			SELECT id, title, content, source, source_ref, created_at
			FROM kb_items
			WHERE user_id = ${userId} AND embedding IS NOT NULL
			AND (embedding <=> ${literal}::vector) < ${KB_DIST_MAX}
			ORDER BY embedding <=> ${literal}::vector
			LIMIT ${k}`,
		)) as Row[];
		return rows.map(toItem);
	}

	/**
	 * C7：语义候选 top-n（RAG 注入专用，与 memory-repo.searchCandidates 对称）：
	 * 余弦距离 <=> 升序，用户隔离在 SQL 层；跳过无向量条目。
	 * 不带距离阈值——阈值交给上层 hybrid 管线（HYBRID_DIST_MAX 单一真相源）。
	 */
	async searchCandidates(
		userId: string,
		queryVec: number[],
		n: number,
	): Promise<KbCandidate[]> {
		const literal = vectorLiteral(queryVec);
		const rows = (await withRetry(
			(sql) => sql`
			SELECT id, title, content, source, source_ref, created_at,
				(embedding <=> ${literal}::vector)::float8 AS distance
			FROM kb_items
			WHERE user_id = ${userId} AND embedding IS NOT NULL
			ORDER BY embedding <=> ${literal}::vector
			LIMIT ${n}`,
		)) as Row[];
		return rows.map((row) => ({ ...toItem(row), distance: row.distance as number }));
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
