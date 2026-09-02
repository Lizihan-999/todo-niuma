/**
 * 四期阶段 2：混合检索管线（向量 + 关键词 → RRF 融合 → 重排）。
 * - AI_HYBRID=off → 纯向量降级路径（kb/memory 均用 searchCandidates + HYBRID_DIST_MAX 统一自裁 0.6）
 * - 混合路径：单条 SQL 双 CTE 一次 Neon 往返取两路候选（向量腿 + ILIKE 多词关键词腿各 LIMIT 12），
 *   向量化失败退化为纯关键词腿；内存 rrfMerge(k=60) 融合；候选 >2 且 AI_RERANK≠off 时调 rerank，null 回退 RRF 序。
 * - 失败逐级降级：混合 → 纯向量 → 纯 ILIKE → []，全程不抛（延续静默降级文化）。
 * - 向量字面量沿用 '$N::vector' 参数化（与 kb-repo/memory-repo 同款），禁 sql.unsafe()。
 */
import { withRetry } from '../db.js';
import { embed } from './client.js';
import { rerank } from './rerank.js';
import { KbRepo } from '../kb-repo.js';
import { MemoryRepo } from '../memory-repo.js';
import { escapeLike } from '../sql-like.js';
import { flagOff } from '../flags.js';

type Row = Record<string, unknown>;

/** 每腿候选上限（向量腿 / 关键词腿同款：12 ≈ 3×topK，给 RRF 与重排留足融合空间） */
const LEG_LIMIT = 12;

/** RRF 融合常数 k：score = Σ 1/(k + rank)，60 为原始论文通用值 */
const RRF_K = 60;

/** 候选数达到该值才调重排（≤2 条时重排无增益，省一次上游调用） */
const RERANK_MIN_CANDIDATES = 3;

/** 关键词腿多词拆分上限（防长查询把 ILIKE 参数撑爆） */
const MAX_KEYWORDS = 6;

/**
 * C7：混合检索余弦距离上限——单一真相源（0=相同、2=相反，0.6 保守截断）。
 * 应用于两混合向量腿（SQL 层）+ 两降级腿（kb/memory 纯向量 searchCandidates 之后自裁），
 * 取代此前分散的 kb-repo KB_DIST_MAX（现仅服务 UI 搜索）与 memory MEMORY_DIST_MAX。
 */
export const HYBRID_DIST_MAX = 0.6;

/** 检索候选（memory 表无 title 字段） */
export interface HybridCandidate {
	id: string;
	content: string;
	title?: string;
}

/** 对外返回的命中：content 原样透传（截断收口在唯一注入点 ai/knowledge.ts），标题原样透传 */
export interface HybridHit {
	content: string;
	title?: string;
}

/**
 * 向量字面量（复刻 kb-repo/memory-repo 同款）：数值全部来自自家 embedding API，
 * 校验有限数值后以 '$N::vector' 参数化方式进入 tagged template（不做任何字符串拼接注入）。
 */
function vectorLiteral(vec: number[]): string {
	if (vec.length === 0 || vec.some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
		throw new Error('hybrid: embedding 向量非法（空或含非有限数值）');
	}
	return `[${vec.join(',')}]`;
}

/**
 * RRF（Reciprocal Rank Fusion）：score = Σ 1/(k + rank)，rank 为腿内 1 起排名（数组下标 + 1）。
 * 每条腿须已按名次升序排列；同 id 跨腿出现时分数相加合并（条目内容保留首次出现的那份）。
 * sort 稳定：同分保留插入序。导出供离线单测。
 */
export function rrfMerge<T extends { id: string }>(
	legs: T[][],
	k: number = RRF_K,
): Array<T & { rrfScore: number }> {
	const scores = new Map<string, number>();
	const byId = new Map<string, T>();
	for (const leg of legs) {
		leg.forEach((item, idx) => {
			scores.set(item.id, (scores.get(item.id) ?? 0) + 1 / (k + idx + 1));
			if (!byId.has(item.id)) byId.set(item.id, item);
		});
	}
	return [...scores.entries()]
		.sort((a, b) => b[1] - a[1])
		.map(([id, rrfScore]) => ({ ...(byId.get(id) as T), rrfScore }));
}

/**
 * 应用重排排列：perm 为 rerank 返回的原下标序列；null（AI_RERANK=off 或任何失败）回退原序。
 * 非法/越界/重复下标防御性跳过；排列未覆盖的候选按原序补在尾部（防上游少回）。导出供离线单测。
 */
export function orderCandidates<T>(candidates: T[], perm: number[] | null): T[] {
	if (!perm) return candidates;
	const seen = new Set<number>();
	const ordered: T[] = [];
	for (const i of perm) {
		if (!Number.isInteger(i) || i < 0 || i >= candidates.length || seen.has(i)) continue;
		seen.add(i);
		ordered.push(candidates[i]);
	}
	for (let i = 0; i < candidates.length; i += 1) {
		if (!seen.has(i)) ordered.push(candidates[i]);
	}
	return ordered;
}

/** 查询拆词 → ILIKE 模式（空白分词，中文整句即单词，与既有整串 %q% 行为一致；上限 6 词） */
function keywordPatterns(query: string): string[] {
	const words = query
		.trim()
		.split(/\s+/)
		.filter((w) => w !== '');
	const picked = (words.length > 0 ? words : [query.trim()]).slice(0, MAX_KEYWORDS);
	return picked.map((w) => `%${escapeLike(w)}%`);
}

/** 把 UNION ALL 行按 leg 标记拆回 [向量腿, 关键词腿]，各自按 rnk 升序（RRF 的输入名次） */
function splitLegs(rows: Row[], toCand: (row: Row) => HybridCandidate): HybridCandidate[][] {
	const vecLeg: Array<{ rnk: number; cand: HybridCandidate }> = [];
	const kwLeg: Array<{ rnk: number; cand: HybridCandidate }> = [];
	for (const row of rows) {
		// ROW_NUMBER 为 bigint，HTTP 驱动可能回字符串，统一 Number 归一
		const entry = { rnk: Number(row.rnk), cand: toCand(row) };
		if (row.leg === 'v') vecLeg.push(entry);
		else kwLeg.push(entry);
	}
	vecLeg.sort((a, b) => a.rnk - b.rnk);
	kwLeg.sort((a, b) => a.rnk - b.rnk);
	return [vecLeg.map((e) => e.cand), kwLeg.map((e) => e.cand)];
}

/** kb 双 CTE：单条 SQL 一次 Neon 往返取向量腿 + 关键词腿（vecLiteral 为 null 时退化为纯关键词腿） */
async function queryKbLegs(
	userId: string,
	patterns: string[],
	vecLiteral: string | null,
): Promise<HybridCandidate[][]> {
	const rows = (await withRetry((sql) => {
		// 嵌套片段由驱动递归合并参数（同 kb-repo createBatch 模式）；驱动不支持片段数组插值，故顺序两两组合
		const wordConds = patterns.map((p) => sql`(title ILIKE ${p} ESCAPE '\\' OR content ILIKE ${p} ESCAPE '\\')`);
		let cond = wordConds[0];
		for (let i = 1; i < wordConds.length; i += 1) cond = sql`${cond} OR ${wordConds[i]}`;
		if (vecLiteral === null) {
			return sql`
				SELECT 'k' AS leg, id, title, content,
					ROW_NUMBER() OVER (ORDER BY created_at DESC) AS rnk
				FROM kb_items
				WHERE user_id = ${userId} AND ${cond}
				ORDER BY created_at DESC
				LIMIT ${LEG_LIMIT}`;
		}
		return sql`
			WITH vec_leg AS (
				SELECT id, title, content,
					ROW_NUMBER() OVER (ORDER BY embedding <=> ${vecLiteral}::vector) AS rnk
				FROM kb_items
				WHERE user_id = ${userId} AND embedding IS NOT NULL
					AND (embedding <=> ${vecLiteral}::vector) < ${HYBRID_DIST_MAX}
				ORDER BY embedding <=> ${vecLiteral}::vector
				LIMIT ${LEG_LIMIT}
			), kw_leg AS (
				SELECT id, title, content,
					ROW_NUMBER() OVER (ORDER BY created_at DESC) AS rnk
				FROM kb_items
				WHERE user_id = ${userId} AND ${cond}
				ORDER BY created_at DESC
				LIMIT ${LEG_LIMIT}
			)
			SELECT 'v' AS leg, id, title, content, rnk FROM vec_leg
			UNION ALL
			SELECT 'k' AS leg, id, title, content, rnk FROM kw_leg`;
	})) as Row[];
	return splitLegs(rows, (row) => {
		const cand: HybridCandidate = { id: row.id as string, content: row.content as string };
		if (row.title !== null && row.title !== undefined) cand.title = row.title as string;
		return cand;
	});
}

/** memory 双 CTE：同 kb 结构，表为 user_memories、关键词腿只查 content（无 title 列） */
async function queryMemoryLegs(
	userId: string,
	patterns: string[],
	vecLiteral: string | null,
): Promise<HybridCandidate[][]> {
	const rows = (await withRetry((sql) => {
		const wordConds = patterns.map((p) => sql`content ILIKE ${p} ESCAPE '\\'`);
		let cond = wordConds[0];
		for (let i = 1; i < wordConds.length; i += 1) cond = sql`${cond} OR ${wordConds[i]}`;
		if (vecLiteral === null) {
			return sql`
				SELECT 'k' AS leg, id, content,
					ROW_NUMBER() OVER (ORDER BY created_at DESC) AS rnk
				FROM user_memories
				WHERE user_id = ${userId} AND ${cond}
				ORDER BY created_at DESC
				LIMIT ${LEG_LIMIT}`;
		}
		return sql`
			WITH vec_leg AS (
				SELECT id, content,
					ROW_NUMBER() OVER (ORDER BY embedding <=> ${vecLiteral}::vector) AS rnk
				FROM user_memories
				WHERE user_id = ${userId} AND embedding IS NOT NULL
					AND (embedding <=> ${vecLiteral}::vector) < ${HYBRID_DIST_MAX}
				ORDER BY embedding <=> ${vecLiteral}::vector
				LIMIT ${LEG_LIMIT}
			), kw_leg AS (
				SELECT id, content,
					ROW_NUMBER() OVER (ORDER BY created_at DESC) AS rnk
				FROM user_memories
				WHERE user_id = ${userId} AND ${cond}
				ORDER BY created_at DESC
				LIMIT ${LEG_LIMIT}
			)
			SELECT 'v' AS leg, id, content, rnk FROM vec_leg
			UNION ALL
			SELECT 'k' AS leg, id, content, rnk FROM kw_leg`;
	})) as Row[];
	return splitLegs(rows, (row) => ({
		id: row.id as string,
		content: row.content as string,
	}));
}

/** 混合路径：embed 查询（失败 → 纯关键词腿，不中断）→ 单 SQL 双 CTE 取两腿 → rrfMerge 融合 */
async function mixedCandidates(
	kind: 'kb' | 'memory',
	apiKey: string,
	userId: string,
	query: string,
): Promise<HybridCandidate[]> {
	let vecLiteral: string | null = null;
	try {
		const [vec] = await embed(apiKey, [query]);
		if (Array.isArray(vec) && vec.length > 0) vecLiteral = vectorLiteral(vec);
	} catch {
		// 向量化失败（拒钥/超时/网络）：退化为纯关键词腿，检索继续
	}
	const patterns = keywordPatterns(query);
	const legs =
		kind === 'kb'
			? await queryKbLegs(userId, patterns, vecLiteral)
			: await queryMemoryLegs(userId, patterns, vecLiteral);
	return rrfMerge(legs.filter((leg) => leg.length > 0));
}

/** 纯向量降级路径（AI_HYBRID=off 或混合失败时用）：kb/memory 均走 searchCandidates，再按 HYBRID_DIST_MAX 统一自裁（C7） */
async function pureVectorCandidates(
	kind: 'kb' | 'memory',
	apiKey: string,
	userId: string,
	query: string,
	topK: number,
): Promise<HybridCandidate[]> {
	const [vec] = await embed(apiKey, [query]);
	if (!Array.isArray(vec) || vec.length === 0) return [];
	if (kind === 'kb') {
		const items = await new KbRepo().searchCandidates(userId, vec, topK);
		return items
			.filter((it) => it.distance < HYBRID_DIST_MAX)
			.map((it) => {
				const cand: HybridCandidate = { id: it.id, content: it.content };
				if (it.title !== undefined) cand.title = it.title;
				return cand;
			});
	}
	const cands = await new MemoryRepo().searchCandidates(userId, vec, topK);
	return cands
		.filter((c) => c.distance < HYBRID_DIST_MAX)
		.map((c) => ({ id: c.id, content: c.content }));
}

/** 纯 ILIKE 兜底（混合与纯向量都失败时的最后一级降级；与既有 list/keywordList 整串 %q% 同款） */
async function pureIlLikeCandidates(
	kind: 'kb' | 'memory',
	userId: string,
	query: string,
	topK: number,
): Promise<HybridCandidate[]> {
	if (kind === 'kb') {
		const items = await new KbRepo().list(userId, { q: query });
		return items.slice(0, topK).map((it) => {
			const cand: HybridCandidate = { id: it.id, content: it.content };
			if (it.title !== undefined) cand.title = it.title;
			return cand;
		});
	}
	const items = await new MemoryRepo().keywordList(userId, query);
	return items.slice(0, topK).map((it) => ({ id: it.id, content: it.content }));
}

/** 逐级降级执行：按序尝试各路径，全部失败返回 null（不抛） */
async function firstSuccess(
	steps: Array<() => Promise<HybridCandidate[]>>,
): Promise<HybridCandidate[] | null> {
	for (const step of steps) {
		try {
			return await step();
		} catch {
			// 本级失败，降到下一级
		}
	}
	return null;
}

/** 送重排的文本：与最终渲染同款拼法（标题：正文），重排看到的即模型将看到的 */
function docText(c: HybridCandidate): string {
	return c.title && c.title.trim() !== '' ? `${c.title.trim()}：${c.content}` : c.content;
}

/**
 * 混合检索入口：kind 选表（kb_items / user_memories），deps 携带用户钥匙、用户 id 与查询文本。
 * 返回按相关性排序的命中（content 不在此截断，由唯一注入点 ai/knowledge.ts 截 300 字）；任何失败静默返回 []，绝不抛。
 */
export async function hybridSearch(
	kind: 'kb' | 'memory',
	deps: { apiKey: string; userId: string; query: string },
	topK = 4,
): Promise<HybridHit[]> {
	const query = deps.query.trim();
	if (query === '' || topK <= 0) return [];

	// 降级链：AI_HYBRID=off → 纯向量 → 纯 ILIKE → []；否则 混合 → 纯向量 → 纯 ILIKE → []
	const hybridOff = flagOff('AI_HYBRID');
	const steps: Array<() => Promise<HybridCandidate[]>> = hybridOff
		? [
				() => pureVectorCandidates(kind, deps.apiKey, deps.userId, query, topK),
				() => pureIlLikeCandidates(kind, deps.userId, query, topK),
			]
		: [
				() => mixedCandidates(kind, deps.apiKey, deps.userId, query),
				() => pureVectorCandidates(kind, deps.apiKey, deps.userId, query, topK),
				() => pureIlLikeCandidates(kind, deps.userId, query, topK),
			];
	const candidates = (await firstSuccess(steps)) ?? [];
	if (candidates.length === 0) return [];

	// 短路矩阵（按优先级）：候选 ≤2 → 跳过重排；AI_RERANK=off → rerank 返回 null；
	// 其余调 rerank()，null（任何失败）→ orderCandidates 回退 RRF 序
	let ordered = candidates;
	if (candidates.length >= RERANK_MIN_CANDIDATES) {
		const perm = await rerank(deps.apiKey, query, candidates.map(docText));
		ordered = orderCandidates(candidates, perm);
	}

	// C7：不在此截断 content——唯一截断点收口到注入处 ai/knowledge.ts（RAG_ITEM_MAX_CHARS）
	return ordered.slice(0, topK).map((c) => {
		const hit: HybridHit = { content: c.content };
		if (c.title !== undefined) hit.title = c.title;
		return hit;
	});
}
