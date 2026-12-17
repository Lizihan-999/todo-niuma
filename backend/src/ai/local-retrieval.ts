export const MAX_QUANTIZED_CACHE_ENTRIES = 2048;

export interface QuantizedVector {
	dim: number;
	int8: Int8Array;
	scale: number;
	binary: Uint8Array;
}

const POPCOUNT_8 = new Uint8Array(256);
for (let i = 0; i < 256; i += 1) {
	let n = i;
	let count = 0;
	while (n > 0) {
		count += n & 1;
		n >>= 1;
	}
	POPCOUNT_8[i] = count;
}

/**
 * 仅对真实 DashScope float32 向量执行对称 int8 + 1-bit sign 二值量化（严禁用于哈希投影向量）。
 */
export function quantizeRealVector(vec: number[]): QuantizedVector {
	const dim = vec.length;
	let maxAbs = 0;
	for (let i = 0; i < dim; i += 1) {
		const abs = Math.abs(vec[i] ?? 0);
		if (abs > maxAbs) maxAbs = abs;
	}
	const scale = maxAbs > 1e-12 ? maxAbs / 127 : 1;
	const int8 = new Int8Array(dim);
	const binary = new Uint8Array(Math.ceil(dim / 8));
	for (let i = 0; i < dim; i += 1) {
		const v = vec[i] ?? 0;
		const q = Math.round(v / scale);
		int8[i] = Math.max(-127, Math.min(127, q));
		if (v >= 0) {
			binary[i >> 3] |= 1 << (i & 7);
		}
	}
	return { dim, int8, scale, binary };
}

export function cosineInt8(a: QuantizedVector, b: QuantizedVector): number {
	const len = Math.min(a.int8.length, b.int8.length);
	if (len === 0) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < len; i += 1) {
		const va = a.int8[i];
		const vb = b.int8[i];
		dot += va * vb;
		normA += va * va;
		normB += vb * vb;
	}
	if (normA === 0 || normB === 0) return 0;
	return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function hammingSimilarity(a: Uint8Array, b: Uint8Array): number {
	const bytes = Math.min(a.length, b.length);
	if (bytes === 0) return 0;
	let diffBits = 0;
	for (let i = 0; i < bytes; i += 1) {
		diffBits += POPCOUNT_8[a[i] ^ b[i]];
	}
	return 1 - diffBits / (bytes * 8);
}

export function dequantizeVector(q: QuantizedVector): number[] {
	const vec = new Array<number>(q.dim);
	for (let i = 0; i < q.dim; i += 1) {
		vec[i] = q.int8[i] * q.scale;
	}
	return vec;
}

/**
 * 有界 LRU 量化缓存（上限 2048），仅缓存真实 DashScope text-embedding-v4 向量。
 */
export class BoundedQuantizedCache {
	private readonly map = new Map<string, QuantizedVector>();
	readonly maxEntries: number;

	constructor(maxEntries = MAX_QUANTIZED_CACHE_ENTRIES) {
		this.maxEntries = Math.max(1, maxEntries);
	}

	get size(): number {
		return this.map.size;
	}

	get(key: string): QuantizedVector | undefined {
		const hit = this.map.get(key);
		if (!hit) return undefined;
		this.map.delete(key);
		this.map.set(key, hit);
		return hit;
	}

	set(key: string, vec: number[]): QuantizedVector {
		const quantized = quantizeRealVector(vec);
		if (this.map.has(key)) {
			this.map.delete(key);
		} else if (this.map.size >= this.maxEntries) {
			const oldest = this.map.keys().next().value;
			if (oldest !== undefined) this.map.delete(oldest);
		}
		this.map.set(key, quantized);
		return quantized;
	}

	clear(): void {
		this.map.clear();
	}
}

const QUERY_FILLER_SPLIT_RE =
	/(?:什么时候|多长时间|多少钱|是多少|有什么|是什么|有没有|能不能|可不可以|为什么|怎么样|怎么|多少|哪些|哪个|哪里|什么|是否|可以|需要|应该|多久|多长|找谁|是谁|几[个天元次]?|吗|呢|吧|啊|的|了|在|是|被|把|将|给|和|与|或|里|中)/g;

const SPARSE_STOP_TOKENS = new Set([
	'什么',
	'多少',
	'怎么',
	'为什么',
	'是否',
	'可以',
	'能不能',
	'时候',
	'一下',
	'请问',
	'帮我',
	'看看',
	'如何',
]);

interface WeightedToken {
	token: string;
	weight: number;
	isCore: boolean;
}

function tokenizeHanRun(run: string, out: Map<string, WeightedToken>, includeGrams: boolean): void {
	if (run.length === 1) {
		if (!SPARSE_STOP_TOKENS.has(run)) {
			const prev = out.get(run);
			if (!prev) out.set(run, { token: run, weight: 0.45, isCore: false });
		}
		return;
	}
	const widths = includeGrams ? [2, 3, 4] : [2];
	for (const width of widths) {
		if (run.length < width) continue;
		const weight = width === 2 ? 1.0 : width === 3 ? 1.45 : 1.8;
		for (let i = 0; i + width <= run.length; i += 1) {
			const gram = run.slice(i, i + width);
			if (SPARSE_STOP_TOKENS.has(gram)) continue;
			const prev = out.get(gram);
			if (!prev || prev.weight < weight) {
				out.set(gram, { token: gram, weight, isCore: width === 2 });
			}
		}
	}
}

function extractWeightedTokens(text: string, isQuery = false): Map<string, WeightedToken> {
	const out = new Map<string, WeightedToken>();
	const cleaned = isQuery
		? text.toLowerCase().replace(QUERY_FILLER_SPLIT_RE, ' ')
		: text.toLowerCase();
	const runs = cleaned.match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? [];
	for (const run of runs) {
		if (/^[a-z0-9]+$/.test(run)) {
			if (run.length >= 2) {
				out.set(run, { token: run, weight: 1.4, isCore: true });
			}
			continue;
		}
		tokenizeHanRun(run, out, true);
	}
	return out;
}

function countOccurrences(haystack: string, needle: string): number {
	if (!needle) return 0;
	let count = 0;
	let pos = 0;
	while (pos < haystack.length) {
		const idx = haystack.indexOf(needle, pos);
		if (idx < 0) break;
		count += 1;
		pos = idx + Math.max(1, needle.length);
	}
	return count;
}

export interface SparseScoreResult {
	id: string;
	score: number;
	lexicalOverlap: number;
	queryCoverage: number;
	rareMatchCount: number;
	rareBodyMatchCount: number;
	bodyOverlap: number;
}

/**
 * 零冲突精确稀疏 Char N-gram (2..4) TF-IDF + BM25 打分器（借鉴 SunntoCoach text_similarity.py）。
 */
export function scoreSparseTfidfBm25(
	query: string,
	docs: Array<{ id: string; title?: string; content: string }>,
): SparseScoreResult[] {
	if (docs.length === 0 || !query.trim()) return [];
	const qTokensMap = extractWeightedTokens(query, true);
	if (qTokensMap.size === 0) return [];
	const qTokens = [...qTokensMap.values()];
	const coreTokens = qTokens.filter((t) => t.isCore);
	const totalCoreWeight =
		(coreTokens.length > 0 ? coreTokens : qTokens).reduce((s, t) => s + t.weight, 0) || 1;

	const docBodies = docs.map((d) => ({
		id: d.id,
		titleLower: (d.title ?? '').toLowerCase(),
		contentLower: d.content.toLowerCase(),
		fullLower: `${d.title ? `${d.title} ` : ''}${d.content}`.toLowerCase(),
	}));
	const avgDl =
		docBodies.reduce((sum, d) => sum + Math.max(1, d.fullLower.length), 0) / docBodies.length;

	// Document frequency per query token
	const df = new Map<string, number>();
	for (const qt of qTokens) {
		let count = 0;
		for (const doc of docBodies) {
			if (doc.fullLower.includes(qt.token)) count += 1;
		}
		df.set(qt.token, count);
	}

	const N = docBodies.length;
	const k1 = 1.2;
	const b = 0.35;

	return docBodies
		.map((doc) => {
			const dlNorm = Math.max(0.3, doc.fullLower.length / Math.max(1, avgDl));
			let bm25Score = 0;
			let matchedCoreWeight = 0;
			let rareMatchCount = 0;
			let rareBodyMatchCount = 0;
			const matchedCore = new Set<string>();
			const matchedBodyCore = new Set<string>();

			for (const qt of qTokens) {
				const tfFull = countOccurrences(doc.fullLower, qt.token);
				if (tfFull === 0) continue;
				const tfContent = countOccurrences(doc.contentLower, qt.token);
				const tfTitle = doc.titleLower ? countOccurrences(doc.titleLower, qt.token) : 0;
				const effectiveTf = tfFull + tfTitle * 1.5;
				const docFreq = df.get(qt.token) ?? 0;
				const idf = Math.max(0.15, Math.log((N + 1) / (docFreq + 0.5)));
				const tfSat = (effectiveTf * (k1 + 1)) / (effectiveTf + k1 * (1 - b + b * dlNorm));
				bm25Score += idf * tfSat * qt.weight;
				if (qt.isCore && docFreq <= 1 && N >= 3) {
					rareMatchCount += 1;
					if (tfContent > 0) rareBodyMatchCount += 1;
				}
				if (qt.isCore || coreTokens.length === 0) {
					matchedCoreWeight += qt.weight;
					matchedCore.add(qt.token);
					if (tfContent > 0) matchedBodyCore.add(qt.token);
				}
			}

			const coreList = [...matchedCore];
			let distinctConcepts = 0;
			for (let i = 0; i < coreList.length; i += 1) {
				const tok = coreList[i];
				const overlapsPrev =
					i > 0 && tok[0] === coreList[i - 1][coreList[i - 1].length - 1];
				if (!overlapsPrev) distinctConcepts += 1;
			}

			const queryCoverage = matchedCoreWeight / totalCoreWeight;
			return {
				id: doc.id,
				score: Number(bm25Score.toFixed(6)),
				lexicalOverlap: Math.max(distinctConcepts, matchedCore.size > 0 ? 1 : 0),
				queryCoverage: Number(queryCoverage.toFixed(4)),
				rareMatchCount,
				rareBodyMatchCount,
				bodyOverlap: matchedBodyCore.size,
			};
		})
		.sort((a, b) => b.score - a.score);
}

/**
 * 本地启发式重排：结合精确 n-gram 覆盖、BM25 密度及词项邻近度返回重排下标序列。
 */
export function localRerank(query: string, docs: string[]): number[] {
	if (docs.length === 0) return [];
	const qTokens = [...extractWeightedTokens(query, true).values()].filter(
		(t) => t.token.length >= 2,
	);
	const scored = docs.map((doc, idx) => {
		const lower = doc.toLowerCase();
		const sparse = scoreSparseTfidfBm25(query, [{ id: String(idx), content: doc }])[0];
		let proximityBonus = 0;
		const positions: number[] = [];
		for (const qt of qTokens) {
			const pos = lower.indexOf(qt.token);
			if (pos >= 0) positions.push(pos);
		}
		if (positions.length >= 2) {
			positions.sort((a, b) => a - b);
			let minSpan = Infinity;
			for (let i = 1; i < positions.length; i += 1) {
				const diff = positions[i] - positions[i - 1];
				if (diff < minSpan) minSpan = diff;
			}
			if (minSpan <= 40) proximityBonus = 1.5;
			else if (minSpan <= 100) proximityBonus = 0.7;
		}
		const total = (sparse?.score ?? 0) + (sparse?.queryCoverage ?? 0) * 3 + proximityBonus;
		return { idx, total };
	});
	return scored.sort((a, b) => b.total - a.total || a.idx - b.idx).map((x) => x.idx);
}
