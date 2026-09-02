import { hybridSearch } from './hybrid.js';
import { getDatabaseUrl } from '../db.js';
import type { KbRepo } from '../kb-repo.js';
import { flagOff } from '../flags.js';

/** 三期 RAG：主人知识库上下文注入。任何失败静默降级为空串，绝不阻断主功能。 */
/** 四期阶段 2：检索内核切混合管线（向量+关键词 → RRF → 重排），对外签名与输出字符串格式逐字节不变。 */

/** 检索条数上限 */
const RAG_TOP_K = 4;

/** 每条参考截断长度（字符） */
const RAG_ITEM_MAX_CHARS = 300;

/**
 * 拉取与 query 相关的知识库上下文（拼成提示词知识段）。
 * - AI_RAG=off 直接返回 ''（逃生门）
 * - 无云库连接串直接返回 ''（本地 JsonRepo 模式不白跑上游 embed）
 * - 空知识库（条目数为 0）直接返回 ''（省一次上游 embed：最坏 +10s 延迟与额度浪费）
 * - 检索走 hybridSearch（混合 → 纯向量 → 纯 ILIKE → [] 逐级降级，全程不抛）；无命中 → ''
 * - 其余任何异常 → ''（整体 try/catch，静默降级，语义与三期一致）
 */
export async function fetchRelevantContext(
	kb: KbRepo,
	apiKey: string,
	userId: string,
	query: string,
): Promise<string> {
	if (flagOff('AI_RAG')) return '';
	if (!getDatabaseUrl()) return '';
	const q = query.trim();
	if (q === '') return '';

	// 空库短路：条目数为 0 时无检索可能，直接省掉上游 embed；
	// count 查询失败也静默返回 ''（保持既有全失败静默降级语义）
	try {
		if ((await kb.count(userId)) === 0) return '';
	} catch {
		return '';
	}

	try {
		const hits = await hybridSearch('kb', { apiKey, userId, query: q }, RAG_TOP_K);
		if (hits.length === 0) return '';

		const lines = hits.map((h) => {
			const body =
				h.title && h.title.trim() !== '' ? `${h.title.trim()}：${h.content}` : h.content;
			return body.length > RAG_ITEM_MAX_CHARS ? body.slice(0, RAG_ITEM_MAX_CHARS) : body;
		});
		return `【主人知识库参考】（仅供背景，不得编造）\n${lines.map((l) => `- ${l}`).join('\n')}`;
	} catch {
		return '';
	}
}
