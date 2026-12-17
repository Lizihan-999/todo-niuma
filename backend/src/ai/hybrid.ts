/**
 * 五期协同 RAG 混合检索管线：
 * - Stage 1/2: rag-router 词法/短语改写与意图门控
 * - Stage 3: 零向量空间污染（offline_local/降级时 vecLiteral=null，绝不以哈希向量查 vector(1024) 列；
 *   真实 DashScope text-embedding-v4 向量经 BoundedQuantizedCache(2048) 量化缓存）+ 精确稀疏 TF-IDF/BM25
 * - Stage 4: RRF(k=60) 融合 + 未命中噪声门控
 * - Stage 5: 两级重排（gte-rerank-v2 / localRerank）
 * - strictLive 模式下 AI_KEY_REQUIRED(402) 直接穿透，不被静默降级吞掉
 */
import { createHash } from 'node:crypto';
import { withRetry } from '../db.js';
import { embed } from './client.js';
import { rerankWithFallback } from './rerank.js';
import { KbRepo } from '../kb-repo.js';
import { MemoryRepo } from '../memory-repo.js';
import { escapeLike } from '../sql-like.js';
import { flagOff } from '../flags.js';
import {
	BoundedQuantizedCache,
	dequantizeVector,
	MAX_QUANTIZED_CACHE_ENTRIES,
	scoreSparseTfidfBm25,
} from './local-retrieval.js';
import { estimateAiCostFromTexts, recordAiUsage } from './quota.js';
import {
	isAiKeyRequiredError,
	resolveRagProviderMode,
	type RagModeResolution,
} from './rag-policy.js';
import { routeAndRewriteQuery, type RewrittenQuery } from './rag-router.js';

type Row = Record<string, unknown>;

const LEG_LIMIT = 12;
const RECENT_FALLBACK_LIMIT = 32;
const RRF_K = 60;
const RERANK_MIN_CANDIDATES = 3;
const MAX_KEYWORDS = 12;

/** 纯词法降级模式（vecLiteral === null）相关性门控阈值 */
const MIN_SPARSE_RELEVANCE = 1.65;
const MIN_SPARSE_COVERAGE = 0.19;

export const HYBRID_DIST_MAX = 0.6;

/** 仅缓存真实 DashScope text-embedding-v4 向量（上限 2048） */
export const quantizedEmbeddingCache = new BoundedQuantizedCache(MAX_QUANTIZED_CACHE_ENTRIES);

export interface HybridCandidate {
	id: string;
	content: string;
	title?: string;
	sourceRef?: string;
}

export interface HybridHit {
	content: string;
	title?: string;
	sourceRef?: string;
}

export interface HybridSearchDeps {
	apiKey: string;
	userId: string;
	query: string;
	live?: boolean;
	send?: boolean;
	mode?: 'chat' | 'plan' | 'parse_text' | 'rank';
	respectRouterGating?: boolean;
}

function sha256Hex(text: string): string {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isUndefinedColumnError(err: unknown): boolean {
	return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '42703';
}

function vectorLiteral(vec: number[]): string {
	if (vec.length === 0 || vec.some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
		throw new Error('hybrid: embedding 向量非法（空或含非有限数值）');
	}
	return `[${vec.join(',')}]`;
}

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

function keywordPatterns(query: string, rewritten?: RewrittenQuery): string[] {
	const kw = rewritten?.keywords ?? [];
	if (kw.length > 0) {
		return kw.slice(0, MAX_KEYWORDS).map((w) => `%${escapeLike(w)}%`);
	}
	const words = query
		.trim()
		.split(/\s+/)
		.filter((w) => w !== '');
	const picked = (words.length > 0 ? words : [query.trim()]).slice(0, MAX_KEYWORDS);
	return picked.map((w) => `%${escapeLike(w)}%`);
}

function splitLegs(
	rows: Row[],
	toCand: (row: Row) => HybridCandidate,
): { vecLeg: HybridCandidate[]; kwLeg: HybridCandidate[]; recentPool: HybridCandidate[] } {
	const vecLeg: Array<{ rnk: number; cand: HybridCandidate }> = [];
	const kwLeg: Array<{ rnk: number; cand: HybridCandidate }> = [];
	const recentPool: HybridCandidate[] = [];
	for (const row of rows) {
		const cand = toCand(row);
		if (row.leg === 'r') {
			recentPool.push(cand);
			continue;
		}
		const entry = { rnk: Number(row.rnk), cand };
		if (row.leg === 'v') vecLeg.push(entry);
		else kwLeg.push(entry);
	}
	vecLeg.sort((a, b) => a.rnk - b.rnk);
	kwLeg.sort((a, b) => a.rnk - b.rnk);
	return {
		vecLeg: vecLeg.map((e) => e.cand),
		kwLeg: kwLeg.map((e) => e.cand),
		recentPool,
	};
}

async function queryKbLegs(
	userId: string,
	patterns: string[],
	vecLiteral: string | null,
): Promise<{ vecLeg: HybridCandidate[]; kwLeg: HybridCandidate[]; recentPool: HybridCandidate[] }> {
	const rows = (await withRetry((sql) => {
		const wordConds = patterns.map(
			(p) => sql`(title ILIKE ${p} ESCAPE '\\' OR content ILIKE ${p} ESCAPE '\\')`,
		);
		let cond = wordConds[0];
		for (let i = 1; i < wordConds.length; i += 1) cond = sql`${cond} OR ${wordConds[i]}`;
		if (vecLiteral === null) {
			return sql`
				WITH kw_leg AS (
					SELECT id, title, content, source_ref,
						ROW_NUMBER() OVER (ORDER BY created_at DESC) AS rnk
					FROM kb_items
					WHERE user_id = ${userId} AND (${cond})
					ORDER BY created_at DESC
					LIMIT ${LEG_LIMIT * 2}
				), recent_leg AS (
					SELECT id, title, content, source_ref,
						ROW_NUMBER() OVER (ORDER BY created_at DESC) AS rnk
					FROM kb_items
					WHERE user_id = ${userId}
					ORDER BY created_at DESC
					LIMIT ${RECENT_FALLBACK_LIMIT}
				)
				SELECT 'k' AS leg, id, title, content, source_ref, rnk FROM kw_leg
				UNION ALL
				SELECT 'r' AS leg, id, title, content, source_ref, rnk FROM recent_leg`;
		}
		return sql`
			WITH vec_leg AS (
				SELECT id, title, content, source_ref,
					ROW_NUMBER() OVER (ORDER BY embedding <=> ${vecLiteral}::vector) AS rnk
				FROM kb_items
				WHERE user_id = ${userId} AND embedding IS NOT NULL
					AND (embedding <=> ${vecLiteral}::vector) < ${HYBRID_DIST_MAX}
				ORDER BY embedding <=> ${vecLiteral}::vector
				LIMIT ${LEG_LIMIT}
			), kw_leg AS (
				SELECT id, title, content, source_ref,
					ROW_NUMBER() OVER (ORDER BY created_at DESC) AS rnk
				FROM kb_items
				WHERE user_id = ${userId} AND (${cond})
				ORDER BY created_at DESC
				LIMIT ${LEG_LIMIT}
			)
			SELECT 'v' AS leg, id, title, content, source_ref, rnk FROM vec_leg
			UNION ALL
			SELECT 'k' AS leg, id, title, content, source_ref, rnk FROM kw_leg`;
	})) as Row[];
	return splitLegs(rows, (row) => {
		const cand: HybridCandidate = { id: row.id as string, content: row.content as string };
		if (row.title !== null && row.title !== undefined) cand.title = row.title as string;
		if (row.source_ref !== null && row.source_ref !== undefined)
			cand.sourceRef = row.source_ref as string;
		return cand;
	});
}

async function queryMemoryLegs(
	userId: string,
	patterns: string[],
	vecLiteral: string | null,
): Promise<{ vecLeg: HybridCandidate[]; kwLeg: HybridCandidate[]; recentPool: HybridCandidate[] }> {
	const runQuery = async (withActiveFilter: boolean) =>
		(await withRetry((sql) => {
			const wordConds = patterns.map((p) => sql`content ILIKE ${p} ESCAPE '\\'`);
			let cond = wordConds[0];
			for (let i = 1; i < wordConds.length; i += 1) cond = sql`${cond} OR ${wordConds[i]}`;
			const activeClause = withActiveFilter
				? sql`status = 'active' AND (expires_at IS NULL OR expires_at > now())`
				: sql`TRUE`;
			if (vecLiteral === null) {
				return sql`
					WITH kw_leg AS (
						SELECT id, content,
							ROW_NUMBER() OVER (ORDER BY created_at DESC) AS rnk
						FROM user_memories
						WHERE user_id = ${userId} AND ${activeClause} AND (${cond})
						ORDER BY created_at DESC
						LIMIT ${LEG_LIMIT * 2}
					), recent_leg AS (
						SELECT id, content,
							ROW_NUMBER() OVER (ORDER BY created_at DESC) AS rnk
						FROM user_memories
						WHERE user_id = ${userId} AND ${activeClause}
						ORDER BY created_at DESC
						LIMIT ${RECENT_FALLBACK_LIMIT}
					)
					SELECT 'k' AS leg, id, content, rnk FROM kw_leg
					UNION ALL
					SELECT 'r' AS leg, id, content, rnk FROM recent_leg`;
			}
			return sql`
				WITH vec_leg AS (
					SELECT id, content,
						ROW_NUMBER() OVER (ORDER BY embedding <=> ${vecLiteral}::vector) AS rnk
					FROM user_memories
					WHERE user_id = ${userId} AND ${activeClause} AND embedding IS NOT NULL
						AND (embedding <=> ${vecLiteral}::vector) < ${HYBRID_DIST_MAX}
					ORDER BY embedding <=> ${vecLiteral}::vector
					LIMIT ${LEG_LIMIT}
				), kw_leg AS (
					SELECT id, content,
						ROW_NUMBER() OVER (ORDER BY created_at DESC) AS rnk
					FROM user_memories
					WHERE user_id = ${userId} AND ${activeClause} AND (${cond})
					ORDER BY created_at DESC
					LIMIT ${LEG_LIMIT}
				)
				SELECT 'v' AS leg, id, content, rnk FROM vec_leg
				UNION ALL
				SELECT 'k' AS leg, id, content, rnk FROM kw_leg`;
		})) as Row[];

	let rows: Row[];
	try {
		rows = await runQuery(true);
	} catch (err) {
		if (!isUndefinedColumnError(err)) throw err;
		rows = await runQuery(false);
	}
	return splitLegs(rows, (row) => ({
		id: row.id as string,
		content: row.content as string,
	}));
}

async function mixedCandidates(
	kind: 'kb' | 'memory',
	apiKey: string,
	userId: string,
	query: string,
	rewritten: RewrittenQuery,
	policy: RagModeResolution,
): Promise<HybridCandidate[]> {
	let vecLiteral: string | null = null;
	if (policy.mode === 'live_dashscope') {
		try {
			const cacheKey = sha256Hex(query);
			const cached = quantizedEmbeddingCache.get(cacheKey);
			if (cached) {
				vecLiteral = vectorLiteral(dequantizeVector(cached));
			} else {
				const effectiveKey = (apiKey ?? process.env.DASHSCOPE_API_KEY ?? '').trim();
				const sharedFallbackKey = (process.env.DASHSCOPE_API_KEY ?? '').trim();
				const started = Date.now();
				const [vec] = await embed(effectiveKey, [query]);
				if (Array.isArray(vec) && vec.length > 0) {
					vecLiteral = vectorLiteral(vec);
					quantizedEmbeddingCache.set(cacheKey, vec);
					await recordAiUsage({
						userId,
						feature: 'embed',
						model: process.env.AI_EMBED_MODEL ?? 'text-embedding-v4',
						usedSharedKey: Boolean(
							sharedFallbackKey && effectiveKey === sharedFallbackKey,
						),
						tokensIn: estimateAiCostFromTexts(query, '').tokensIn,
						tokensOut: 0,
						latencyMs: Date.now() - started,
						status: 'ok',
					}).catch(() => undefined);
				}
			}
		} catch (err) {
			if (policy.strictLive && isAiKeyRequiredError(err)) throw err;
			// 向量化非严格实时失败：退化为纯稀疏/关键词腿（vecLiteral = null）
		}
	}

	const patterns = keywordPatterns(query, rewritten);
	const { vecLeg, kwLeg, recentPool } =
		kind === 'kb'
			? await queryKbLegs(userId, patterns, vecLiteral)
			: await queryMemoryLegs(userId, patterns, vecLiteral);

	const uniqueMap = new Map<string, HybridCandidate>();
	for (const c of [...vecLeg, ...kwLeg, ...recentPool]) {
		if (!uniqueMap.has(c.id)) uniqueMap.set(c.id, c);
	}
	const pool = [...uniqueMap.values()];
	if (pool.length === 0) return [];

	const sparseQuery = rewritten.expandedQueries.join(' ') || query;
	const sparseRanked = scoreSparseTfidfBm25(sparseQuery, pool);

	if (vecLiteral === null) {
		const minRelevance =
			pool.length === 1 ? 0.25 : pool.length === 2 ? 0.65 : MIN_SPARSE_RELEVANCE;
		const passedIds = new Set(
			sparseRanked
				.filter(
					(r) =>
						r.score >= minRelevance &&
						r.lexicalOverlap >= 1 &&
						r.bodyOverlap >= 1 &&
						r.queryCoverage >= MIN_SPARSE_COVERAGE &&
						(pool.length === 1 ||
							(pool.length === 2
								? (r.bodyOverlap >= 2 &&
										r.queryCoverage >= 0.35 &&
										r.score >= 1.2) ||
									(r.bodyOverlap >= 1 && r.queryCoverage >= 0.6)
								: r.rareBodyMatchCount >= 1 ||
									(r.bodyOverlap >= 2 && r.queryCoverage >= 0.35))),
				)
				.map((r) => r.id),
		);
		if (passedIds.size === 0) return [];

		const sparseLeg = sparseRanked
			.filter((r) => passedIds.has(r.id))
			.map((r) => uniqueMap.get(r.id)!)
			.filter(Boolean);
		const gatedKwLeg = kwLeg.filter((c) => passedIds.has(c.id));
		// 保留 sparseLeg 首位主导并融合 gatedKwLeg
		return rrfMerge([sparseLeg, sparseLeg, gatedKwLeg].filter((leg) => leg.length > 0));
	}

	// 真实向量 + SQL 关键词 + 精确稀疏打分三腿 RRF 融合
	const sparseLeg = sparseRanked
		.filter((r) => r.score > 0.5)
		.slice(0, LEG_LIMIT)
		.map((r) => uniqueMap.get(r.id)!)
		.filter(Boolean);
	return rrfMerge([vecLeg, kwLeg, sparseLeg].filter((leg) => leg.length > 0));
}

async function pureVectorCandidates(
	kind: 'kb' | 'memory',
	apiKey: string,
	userId: string,
	query: string,
	topK: number,
	policy: RagModeResolution,
): Promise<HybridCandidate[]> {
	if (policy.mode === 'offline_local') return [];
	const cacheKey = sha256Hex(query);
	const cached = quantizedEmbeddingCache.get(cacheKey);
	let vec: number[] | undefined = cached ? dequantizeVector(cached) : undefined;
	if (!vec) {
		const effectiveKey = (apiKey ?? process.env.DASHSCOPE_API_KEY ?? '').trim();
		const sharedFallbackKey = (process.env.DASHSCOPE_API_KEY ?? '').trim();
		const started = Date.now();
		const [freshVec] = await embed(effectiveKey, [query]);
		vec = freshVec;
		if (Array.isArray(vec) && vec.length > 0) {
			quantizedEmbeddingCache.set(cacheKey, vec);
			await recordAiUsage({
				userId,
				feature: 'embed',
				model: process.env.AI_EMBED_MODEL ?? 'text-embedding-v4',
				usedSharedKey: Boolean(sharedFallbackKey && effectiveKey === sharedFallbackKey),
				tokensIn: estimateAiCostFromTexts(query, '').tokensIn,
				tokensOut: 0,
				latencyMs: Date.now() - started,
				status: 'ok',
			}).catch(() => undefined);
		}
	}
	if (!Array.isArray(vec) || vec.length === 0) return [];

	if (kind === 'kb') {
		const items = await new KbRepo().searchCandidates(userId, vec, topK);
		return items
			.filter((it) => it.distance < HYBRID_DIST_MAX)
			.map((it) => {
				const cand: HybridCandidate = { id: it.id, content: it.content };
				if (it.title !== undefined) cand.title = it.title;
				if (it.sourceRef !== undefined) cand.sourceRef = it.sourceRef;
				return cand;
			});
	}
	const cands = await new MemoryRepo().searchCandidates(userId, vec, topK);
	return cands
		.filter((c) => c.distance < HYBRID_DIST_MAX)
		.map((c) => ({ id: c.id, content: c.content }));
}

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
			if (it.sourceRef !== undefined) cand.sourceRef = it.sourceRef;
			return cand;
		});
	}
	const items = await new MemoryRepo().keywordList(userId, query);
	return items.slice(0, topK).map((it) => ({ id: it.id, content: it.content }));
}

async function firstSuccess(
	steps: Array<() => Promise<HybridCandidate[]>>,
	strictLive: boolean,
): Promise<HybridCandidate[] | null> {
	for (const step of steps) {
		try {
			return await step();
		} catch (err) {
			if (strictLive && isAiKeyRequiredError(err)) throw err;
		}
	}
	return null;
}

function docText(c: HybridCandidate): string {
	return c.title && c.title.trim() !== '' ? `${c.title.trim()}：${c.content}` : c.content;
}

export async function hybridSearch(
	kind: 'kb' | 'memory',
	deps: HybridSearchDeps,
	topK = 4,
): Promise<HybridHit[]> {
	const query = deps.query.trim();
	if (query === '' || topK <= 0) return [];

	const policy = resolveRagProviderMode({
		live: deps.live,
		send: deps.send,
		apiKey: deps.apiKey,
	});
	const rewritten = routeAndRewriteQuery(query, {
		mode: deps.mode,
		forceKb: kind === 'kb' && !deps.respectRouterGating,
		forceMemory: kind === 'memory' && !deps.respectRouterGating,
	});
	if (deps.respectRouterGating) {
		if (kind === 'kb' && !rewritten.shouldRetrieveKb) return [];
		if (kind === 'memory' && !rewritten.shouldRetrieveMemory) return [];
	}

	const hybridOff = flagOff('AI_HYBRID');
	const steps: Array<() => Promise<HybridCandidate[]>> = hybridOff
		? [() => pureVectorCandidates(kind, deps.apiKey, deps.userId, query, topK, policy)]
		: [
				() => mixedCandidates(kind, deps.apiKey, deps.userId, query, rewritten, policy),
				() => pureVectorCandidates(kind, deps.apiKey, deps.userId, query, topK, policy),
				() => pureIlLikeCandidates(kind, deps.userId, query, topK),
			];
	const candidates = (await firstSuccess(steps, policy.strictLive)) ?? [];
	if (candidates.length === 0) return [];

	let ordered = candidates;
	if (candidates.length >= RERANK_MIN_CANDIDATES) {
		const docsTexts = candidates.map(docText);
		const started = Date.now();
		const perm = await rerankWithFallback(deps.apiKey, rewritten.rawQuery, docsTexts, policy);
		if (policy.mode === 'live_dashscope' && !flagOff('AI_RERANK')) {
			const effectiveKey = (deps.apiKey ?? process.env.DASHSCOPE_API_KEY ?? '').trim();
			const sharedFallbackKey = (process.env.DASHSCOPE_API_KEY ?? '').trim();
			await recordAiUsage({
				userId: deps.userId,
				feature: 'rerank',
				model: process.env.AI_RERANK_MODEL ?? 'gte-rerank-v2',
				usedSharedKey: Boolean(sharedFallbackKey && effectiveKey === sharedFallbackKey),
				tokensIn: estimateAiCostFromTexts(
					`${rewritten.rawQuery}\n${docsTexts.join('\n')}`,
					'',
				).tokensIn,
				tokensOut: 0,
				latencyMs: Date.now() - started,
				status: perm ? 'ok' : 'degraded',
			}).catch(() => undefined);
		}
		ordered = orderCandidates(candidates, perm);
	}

	return ordered.slice(0, topK).map((c) => {
		const hit: HybridHit = { content: c.content };
		if (c.title !== undefined) hit.title = c.title;
		if (c.sourceRef !== undefined) hit.sourceRef = c.sourceRef;
		return hit;
	});
}
