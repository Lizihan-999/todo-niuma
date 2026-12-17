import { hybridSearch } from './hybrid.js';
import { getDatabaseUrl } from '../db.js';
import type { KbRepo } from '../kb-repo.js';
import { flagOff } from '../flags.js';
import { formatKnowledgeContext } from './rag-context.js';
import { isAiKeyRequiredError, resolveRagProviderMode } from './rag-policy.js';
import { routeAndRewriteQuery } from './rag-router.js';

/** 检索条数上限 */
const RAG_TOP_K = 4;

export interface FetchRelevantContextOpts {
	mode?: 'chat' | 'plan' | 'parse_text' | 'rank';
	live?: boolean;
	send?: boolean;
}

/**
 * 拉取与 query 相关的知识库上下文（拼成提示词知识段）。
 * - AI_RAG=off 直接返回 ''
 * - strictLive 缺密钥时立即抛出 402 AI_KEY_REQUIRED（绝不静默吞掉）
 * - 始终透传原始 rawQuery 给 formatKnowledgeContext(hits, rawQuery) 以保留所有原始词面 n-gram
 */
export async function fetchRelevantContext(
	kb: KbRepo,
	apiKey: string,
	userId: string,
	query: string,
	opts?: FetchRelevantContextOpts,
): Promise<string> {
	if (flagOff('AI_RAG')) return '';
	const q = query.trim();
	if (q === '') return '';

	const policy = resolveRagProviderMode({
		live: opts?.live,
		send: opts?.send,
		apiKey,
	});
	if (!getDatabaseUrl()) return '';

	const mode = opts?.mode ?? 'chat';
	const rewritten = routeAndRewriteQuery(q, { mode });
	if (!rewritten.shouldRetrieveKb) return '';

	try {
		if ((await kb.count(userId)) === 0) return '';
	} catch {
		return '';
	}

	try {
		const hits = await hybridSearch(
			'kb',
			{
				apiKey,
				userId,
				query: q,
				live: opts?.live,
				send: opts?.send,
				mode,
			},
			RAG_TOP_K,
		);
		if (hits.length === 0) return '';

		// 强制透传原始 rawQuery，绝不用改写后缩窄的 canonicalQuery 替代
		return formatKnowledgeContext(hits, q);
	} catch (err) {
		if (policy.strictLive && isAiKeyRequiredError(err)) throw err;
		return '';
	}
}
