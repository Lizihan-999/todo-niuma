/**
 * 四期阶段 2：百炼原生 rerank 端点客户端，零新依赖。
 * 复刻 client.ts callChat 骨架：AbortSignal 超时 / 429·5xx 重试 1 次（退避 1s）/ 401·403 → AI_KEY_INVALID。
 * 注意走百炼原生端点（非 compatible-mode/v1）：body 为 { model, input: { query, documents }, parameters: { top_n } }，
 * 响应取 output.results[{ index, relevance_score }]。
 * 对外绝不抛错：任何失败（含 AI_RERANK=off 逃生门）返回 null，由调用方回退原序（静默降级文化）。
 */
import type { AiError } from './client.js';
import { flagOff } from '../flags.js';

/** 重排调用超时 8 秒（比文本对话轻，短超时快失败；重试 1 次已覆盖瞬时抖动） */
const RERANK_TIMEOUT_MS = 8_000;

/** 429/5xx 重试 1 次前的退避时间（与 client.ts 同款） */
const RETRY_BACKOFF_MS = 1_000;

/** 百炼原生重排端点（不是 compatible-mode） */
const RERANK_URL = 'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank';

/** 默认重排模型：gte-rerank-v1 已下线，固定 v2；AI_RERANK_MODEL 可覆盖 */
const DEFAULT_RERANK_MODEL = 'gte-rerank-v2';

/** 上游 401/403：钥匙被拒——与 client.ts invalidKeyError 同构（该工具未导出，且本 commit 只触碰 knowledge.ts，故本地复刻） */
function invalidKeyError(detail: string): AiError {
	const err: AiError = new Error(`这把钥匙开不了门（上游拒绝鉴权）：${detail.slice(0, 200)}`);
	err.status = 400;
	err.code = 'AI_KEY_INVALID';
	return err;
}

/** 上游其他异常——与 client.ts upstreamError 同构（同上，本地复刻） */
function upstreamError(status: number, detail: string): AiError {
	const err: AiError = new Error(`重排出师不利（上游 ${status}）：${detail.slice(0, 200)}`);
	err.status = 502;
	return err;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** output.results 单条：index 指向入参 documents 的下标，relevance_score 为相关性得分 */
interface RerankResult {
	index: number;
	relevance_score: number;
}

/**
 * 提取并自检重排响应（对齐 extractEmbeddings 的严格风格）：
 * results 必须为非空数组且条数不超过输入条数，每条 index 落在 [0, documents.length) 且得分为有限数值，
 * 否则抛与上游错误同类的 AiError（被外层 rerank 捕获后降级为 null）。
 */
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

/** 单次重排调用：复刻 callChat 骨架（超时 / 429·5xx 重试 1 次 / 401·403 拒钥 / 超时 504） */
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
			// 超时/网络错误也走一次重试；仍失败则抛 504 语义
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
			// 401/403 是钥匙问题，重试无意义，直接抛 AI_KEY_INVALID
			if (res.status === 401 || res.status === 403) throw invalidKeyError(lastDetail);
			// 429/5xx 重试 1 次，其余状态直接抛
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
 * 对 docs 按 query 相关性重排，返回按相关性降序的原下标序列。
 * 任何失败（AI_RERANK=off / 钥匙被拒 / 超时 / 响应非法）一律返回 null，由调用方回退原序，绝不抛。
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
		// 按相关性降序取原下标；上游若返回重复 index（不应发生）只取首次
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
