import { createHash } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { KbItem, KbSource } from '@todo/shared';
import { embed } from '../ai/client.js';
import { authorizeAiCall, estimateAiCostFromTexts, recordAiUsage } from '../ai/quota.js';
import { getDatabaseUrl } from '../db.js';
import { readBody } from '../http.js';
import { combineErrors } from '../validate.js';
import { KbRepo, type KbInsertInput } from '../kb-repo.js';
import { checkKbContent, checkKbSource, checkKbSourceRef, checkKbTitle } from '../kb-validate.js';
import type { TodoRepo } from '../repo.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 单用户知识库配额上限 */
const KB_QUOTA_MAX = 500;

/** 批量入库上限 */
const KB_BATCH_MAX = 20;

/** 语义检索返回条数 */
const KB_SEARCH_TOP_K = 10;

function requestUserId(req: Request): string {
	return (req as unknown as { userId: string }).userId;
}

/** Express 5 参数类型收窄为单值字符串 */
function routeId(req: Request): string {
	return req.params.id as string;
}

function sha256Hex(text: string): string {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 语义检索失败时的兜底：ILIKE 关键词检索（不阻断列表） */
async function fallbackKeywordList(kb: KbRepo, userId: string, q: string): Promise<KbItem[]> {
	try {
		return await kb.list(userId, { q });
	} catch {
		return [];
	}
}

/** 把一条合法输入转成仓储入库参数（embed 结果由调用方按原序对齐传入） */
function toInsertInput(
	item: { title?: string; content: string; source: KbSource; sourceRef?: string },
	embedding: number[] | null,
): KbInsertInput {
	const input: KbInsertInput = {
		content: item.content,
		source: item.source,
		contentHash: sha256Hex(item.content),
		embedding,
	};
	if (item.title !== undefined) input.title = item.title;
	if (item.sourceRef !== undefined) input.sourceRef = item.sourceRef;
	return input;
}

/**
 * 三期个人知识库路由。
 * 错误语义：校验/配额 400、钥匙缺失 402（复用 AI_KEY_REQUIRED）、内容重复 409、非本人 404、
 * 无云库 503；AI 上游异常由 client.ts 抛 AiError 走统一错误中间件。
 */
export function createKbRouter(repo: TodoRepo): Router {
	const router = Router();
	const kb = new KbRepo();

	/** 知识库是云端功能：无云库连接串或 JSON 仓储模式时所有端点 503 明确文案 */
	function requireCloud(res: Response): boolean {
		if (!getDatabaseUrl()) {
			res.status(503).json({ error: '知识库是云端功能，服务端还没连上云库' });
			return false;
		}
		return true;
	}

	// GET /api/kb/items —— 列表；?q= 时先语义检索，失败降级 ILIKE（不阻断）
	router.get('/items', async (req: Request, res: Response) => {
		if (!requireCloud(res)) return;
		const userId = requestUserId(req);
		const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';

		if (q === '') {
			res.json({ items: await kb.list(userId) });
			return;
		}

		try {
			const auth = await authorizeAiCall(repo, userId, 'embed');
			const started = Date.now();
			let vec: number[] | undefined;
			try {
				[vec] = await embed(auth.apiKey, [q]);
				const est = estimateAiCostFromTexts(q, '');
				await recordAiUsage({
					userId,
					feature: 'embed',
					model: process.env.AI_EMBED_MODEL ?? 'text-embedding-v4',
					usedSharedKey: auth.usedSharedKey,
					reservationId: auth.reservationId,
					tokensIn: est.tokensIn,
					tokensOut: 0,
					latencyMs: Date.now() - started,
					status: 'ok',
				});
			} catch (err) {
				await recordAiUsage({
					userId,
					feature: 'embed',
					model: process.env.AI_EMBED_MODEL ?? 'text-embedding-v4',
					usedSharedKey: auth.usedSharedKey,
					reservationId: auth.reservationId,
					latencyMs: Date.now() - started,
					status: 'failed',
					errorCode: (err as { code?: string })?.code,
				});
				throw err;
			}
			res.json({ items: await kb.searchTopK(userId, vec, KB_SEARCH_TOP_K) });
		} catch {
			// 语义检索任何环节失败（无钥匙/额度耗尽/上游异常）都降级关键词兜底，不阻断列表
			res.json({ items: await fallbackKeywordList(kb, userId, q) });
		}
	});

	// POST /api/kb/items —— 单条入库：校验 → 配额 → 钥匙 → 向量化 → 写入
	router.post('/items', async (req: Request, res: Response, next) => {
		if (!requireCloud(res)) return;
		const userId = requestUserId(req);

		try {
			const body = readBody(req);
			const error = combineErrors([
				checkKbContent(body.content),
				checkKbSource(body.source),
				checkKbTitle(body.title),
				checkKbSourceRef(body.sourceRef),
			]);
			if (error) {
				res.status(400).json({ error });
				return;
			}

			if ((await kb.count(userId)) >= KB_QUOTA_MAX) {
				res.status(400).json({
					error: `知识库满了（上限 ${KB_QUOTA_MAX} 条），先删点旧的再塞`,
				});
				return;
			}

			const content = body.content as string;
			const auth = await authorizeAiCall(repo, userId, 'embed');
			const started = Date.now();
			let vec: number[];
			try {
				[vec] = await embed(auth.apiKey, [content]);
				const est = estimateAiCostFromTexts(content, '');
				await recordAiUsage({
					userId,
					feature: 'embed',
					model: process.env.AI_EMBED_MODEL ?? 'text-embedding-v4',
					usedSharedKey: auth.usedSharedKey,
					reservationId: auth.reservationId,
					tokensIn: est.tokensIn,
					tokensOut: 0,
					latencyMs: Date.now() - started,
					status: 'ok',
				});
			} catch (err) {
				await recordAiUsage({
					userId,
					feature: 'embed',
					model: process.env.AI_EMBED_MODEL ?? 'text-embedding-v4',
					usedSharedKey: auth.usedSharedKey,
					reservationId: auth.reservationId,
					latencyMs: Date.now() - started,
					status: 'failed',
					errorCode: (err as { code?: string })?.code,
				});
				throw err;
			}
			const input = toInsertInput(
				{
					title: body.title as string | undefined,
					content,
					source: body.source as KbSource,
					sourceRef: body.sourceRef as string | undefined,
				},
				vec,
			);

			const outcome = await kb.create(userId, input);
			if (outcome.duplicate) {
				res.status(409).json({ error: '这条知识库里早就有了，不用反复塞（内容重复）' });
				return;
			}
			res.status(201).json(outcome.item);
		} catch (err) {
			next(err);
		}
	});

	// POST /api/kb/items/batch —— 批量入库（≤20）：逐条校验指明第几条；仓储侧单语句原子落库，冲突条目跳过计数
	router.post('/items/batch', async (req: Request, res: Response, next) => {
		if (!requireCloud(res)) return;
		const userId = requestUserId(req);
		const body = readBody(req);

		if (!Array.isArray(body.items)) {
			res.status(400).json({ error: 'items 必须是数组' });
			return;
		}
		if (body.items.length === 0) {
			res.status(400).json({ error: 'items 不能为空，至少给一条' });
			return;
		}
		if (body.items.length > KB_BATCH_MAX) {
			res.status(400).json({
				error: `一次最多批量塞 ${KB_BATCH_MAX} 条，这次来了 ${body.items.length} 条`,
			});
			return;
		}

		const errors: string[] = [];
		(body.items as unknown[]).forEach((entry, index) => {
			if (typeof entry !== 'object' || entry === null) {
				errors.push(`第 ${index + 1} 条：条目必须是对象`);
				return;
			}
			const rec = entry as Record<string, unknown>;
			const error = combineErrors([
				checkKbContent(rec.content),
				checkKbSource(rec.source),
				checkKbTitle(rec.title),
				checkKbSourceRef(rec.sourceRef),
			]);
			if (error) errors.push(`第 ${index + 1} 条：${error}`);
		});
		if (errors.length > 0) {
			res.status(400).json({ error: errors.join('; ') });
			return;
		}

		try {
			// 配额先查：现有 + 新增 ≤ 500
			const existing = await kb.count(userId);
			if (existing + (body.items as unknown[]).length > KB_QUOTA_MAX) {
				res.status(400).json({
					error: `知识库满了（上限 ${KB_QUOTA_MAX} 条）：已有 ${existing} 条，这次还想塞 ${(body.items as unknown[]).length} 条`,
				});
				return;
			}

			const inputs = body.items as Array<{
				title?: string;
				content: string;
				source: KbSource;
				sourceRef?: string;
			}>;
			const auth = await authorizeAiCall(repo, userId, 'embed');
			const started = Date.now();
			let vectors: number[][];
			try {
				// embed 内部按 10 条分片串行，按原序返回
				vectors = await embed(
					auth.apiKey,
					inputs.map((i) => i.content),
				);
				const est = estimateAiCostFromTexts(inputs.map((i) => i.content).join('\n'), '');
				await recordAiUsage({
					userId,
					feature: 'embed',
					model: process.env.AI_EMBED_MODEL ?? 'text-embedding-v4',
					usedSharedKey: auth.usedSharedKey,
					reservationId: auth.reservationId,
					tokensIn: est.tokensIn,
					tokensOut: 0,
					latencyMs: Date.now() - started,
					status: 'ok',
				});
			} catch (err) {
				await recordAiUsage({
					userId,
					feature: 'embed',
					model: process.env.AI_EMBED_MODEL ?? 'text-embedding-v4',
					usedSharedKey: auth.usedSharedKey,
					reservationId: auth.reservationId,
					latencyMs: Date.now() - started,
					status: 'failed',
					errorCode: (err as { code?: string })?.code,
				});
				throw err;
			}
			const result = await kb.createBatch(
				userId,
				inputs.map((item, i) => toInsertInput(item, vectors[i] ?? null)),
			);
			res.status(201).json(result);
		} catch (err) {
			next(err);
		}
	});

	// DELETE /api/kb/items/:id —— 204；非本人/不存在/非法 UUID 404
	router.delete('/items/:id', async (req: Request, res: Response, next) => {
		if (!requireCloud(res)) return;
		const id = routeId(req);
		if (!UUID_RE.test(id)) {
			res.status(404).json({ error: '这条知识不存在，或者不是你的' });
			return;
		}
		try {
			const userId = requestUserId(req);
			const deleted = await kb.delete(userId, id);
			if (!deleted) {
				res.status(404).json({ error: '这条知识不存在，或者不是你的' });
				return;
			}
			res.status(204).end();
		} catch (err) {
			next(err);
		}
	});

	return router;
}
