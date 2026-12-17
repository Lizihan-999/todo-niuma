/**
 * 四期阶段 2：百炼原生 rerank 端点客户端 + 本地启发式重排降级。
 * - `rerank(apiKey, query, docs)`: 保持向后兼容签名，任何失败返回 null。
 * - `rerankWithFallback(apiKey, query, docs, policy)`:
 *   - offline_local / AI_RERANK=off（本地降级）→ offline_local 走 localRerank，AI_RERANK=off 返回 null；
 *   - live_dashscope → 调用 gte-rerank-v2；strictLive 缺密钥抛 402 AI_KEY_REQUIRED，瞬态网络/5xx 降级 localRerank。
 */
import type { AiError } from './client.js';
import { flagOff } from '../flags.js';
import { localRerank } from './local-retrieval.js';
import {
	isAiKeyRequiredError,
	makeAiKeyRequiredError,
	resolveRagProviderMode,
	type RagModeResolution,
} from './rag-policy.js';

const RERANK_TIMEOUT_MS = 8_000;
const RETRY_BACKOFF_MS = 1_000;
const RERANK_URL = 'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank';
const DEFAULT_RERANK_MODEL = 'gte-rerank-v2';

function invalidKeyError(detail: string): AiError {
	const err: AiError = new Error(`这把钥匙开不了门（上游拒绝鉴权）：${detail.slice(0, 200)}`);
	err.status = 400;
	err.code = 'AI_KEY_INVALID';
	return err;
}

function upstreamError(status: number, detail: string): AiError {
	const err: AiError = new Error(`重排出师不利（上游 ${status}）：${detail.slice(0, 200)}`);
	err.status = 502;
	return err;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

interface RerankResult {
	index: number;
	relevance_score: number;
}

function extractRerankResults(data: unknown, expected: number): RerankResult[] {
	const results = (data as { output?: { results?: RerankResult[] } })?.output?.results;
	if (!Array.isArray(results) || results.length === 0 || results.length > expected) {
		throw upstreamError(
			200,
			`重排返回条数异常：${Array.isArray(results) ? results.length : 0} 条（输入 ${expected} 条）`,
		);
	}
	for (const r of results) {
		if (
			!Number.isInteger(r?.index) ||
			r.index < 0 ||
			r.index >= expected ||
			typeof r?.relevance_score !== 'number' ||
			!Number.isFinite(r.relevance_score)
		) {
			throw upstreamError(200, '重排返回非法结果项（index 越界或得分非有限数值）');
		}
	}
	return results;
}

async function callRerank(
	apiKey: string,
	query: string,
	documents: string[],
): Promise<RerankResult[]> {
	const model = process.env.AI_RERANK_MODEL ?? DEFAULT_RERANK_MODEL;
	const body = { model, input: { query, documents }, parameters: { top_n: documents.length } };

	let lastStatus = 0;
	let lastDetail = '';
	for (let attempt = 0; attempt < 2; attempt += 1) {
		if (attempt > 0) await sleep(RETRY_BACKOFF_MS);
		let res: Response;
		try {
			res = await fetch(RERANK_URL, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(RERANK_TIMEOUT_MS),
			});
		} catch (cause) {
			if ((cause as { name?: string })?.name === 'AbortError') {
				const err: AiError = new Error(`重排超时：${String(cause)}`.slice(0, 200));
				err.status = 504;
				throw err;
			}
			if (attempt === 0) {
				lastStatus = 408;
				lastDetail = cause instanceof Error ? cause.message : String(cause);
				continue;
			}
			const err: AiError = new Error(
				`重排迟迟不回话（超时或网络异常）：${lastDetail || String(cause)}`.slice(0, 200),
			);
			err.status = 504;
			throw err;
		}

		if (!res.ok) {
			lastStatus = res.status;
			lastDetail = await res.text().catch(() => '');
			if (res.status === 401 || res.status === 403) throw invalidKeyError(lastDetail);
			if ((res.status === 429 || res.status >= 500) && attempt === 0) continue;
			throw upstreamError(res.status, lastDetail);
		}

		const data: unknown = await res.json().catch(() => null);
		if (!data) throw upstreamError(res.status, '响应不是合法 JSON');
		return extractRerankResults(data, documents.length);
	}
	throw upstreamError(lastStatus, lastDetail);
}

/**
 * 保留既有对外签名：任何失败（AI_RERANK=off / 钥匙被拒 / 超时 / 响应非法）返回 null。
 */
export async function rerank(
	apiKey: string,
	query: string,
	docs: string[],
): Promise<number[] | null> {
	if (flagOff('AI_RERANK')) return null;
	if (docs.length === 0 || query.trim() === '') return null;
	try {
		const results = await callRerank(apiKey, query, docs);
		const seen = new Set<number>();
		const order: number[] = [];
		for (const r of [...results].sort((a, b) => b.relevance_score - a.relevance_score)) {
			if (seen.has(r.index)) continue;
			seen.add(r.index);
			order.push(r.index);
		}
		return order.length > 0 ? order : null;
	} catch {
		return null;
	}
}

/**
 * 5-Stage RAG 两级重排入口：
 * - offline_local：直接走零成本本地启发式 localRerank（尊重 AI_RERANK=off）
 * - live_dashscope：调用 DashScope gte-rerank-v2；strictLive 缺 key 抛 402，瞬态异常降级 localRerank
 */
export async function rerankWithFallback(
	apiKey: string,
	query: string,
	docs: string[],
	policy?: RagModeResolution,
): Promise<number[] | null> {
	if (flagOff('AI_RERANK')) return null;
	if (docs.length === 0 || query.trim() === '') return null;

	const resolved = policy ?? resolveRagProviderMode({ apiKey });
	if (resolved.mode === 'offline_local') {
		return localRerank(query, docs);
	}
	const key = (apiKey ?? '').trim();
	if (!key) {
		if (resolved.strictLive) throw makeAiKeyRequiredError();
		return localRerank(query, docs);
	}
	try {
		const results = await callRerank(key, query, docs);
		const seen = new Set<number>();
		const order: number[] = [];
		for (const r of [...results].sort((a, b) => b.relevance_score - a.relevance_score)) {
			if (seen.has(r.index)) continue;
			seen.add(r.index);
			order.push(r.index);
		}
		return order.length > 0 ? order : localRerank(query, docs);
	} catch (err) {
		if (resolved.strictLive && isAiKeyRequiredError(err)) throw err;
		return localRerank(query, docs);
	}
}
