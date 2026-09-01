import { Router, type Request, type Response } from 'express';
import type { Task } from '@todo/shared';
import {
	chatJSON,
	chatVision,
	getTextModelOptions,
	getVisionModelOptions,
	listModels,
	type AiError,
} from '../ai/client.js';
import { fetchRelevantContext } from '../ai/knowledge.js';
import { decryptKey } from '../ai/secrets.js';
import { extractJSON, parseDrafts, parseRanking } from '../ai/parse.js';
import { buildParseImagePrompt, buildParseTextPrompt, buildRankPrompt } from '../ai/prompts.js';
import { readBody } from '../http.js';
import { KbRepo } from '../kb-repo.js';
import type { TodoRepo } from '../repo.js';

/** 文本拆解输入上限（字符数），超限 400 */
const PARSE_TEXT_MAX_LENGTH = 2000;

/** rank 参与排班的任务上限，超出按启发式截取 */
const RANK_MAX_TASKS = 60;

/** 识图 dataUrl 白名单前缀 */
const IMAGE_DATA_URL_PREFIXES = ['data:image/jpeg;base64,', 'data:image/png;base64,'];

const PRIORITY_RANK: Record<Task['priority'], number> = { low: 1, medium: 2, high: 3 };

function requestUserId(req: Request): string {
	return (req as unknown as { userId: string }).userId;
}

/**
 * 二期阶段 1：解析当前用户的百炼钥匙。
 * 优先级：用户自带钥匙（解密）→ 运维兜底开关（AI_SHARED_KEY_FALLBACK=on 时用共享钥匙）→ 402。
 * 不用 401：避免前端把业务错误误判为登录失效而登出。
 */
export async function resolveUserKey(repo: TodoRepo, userId: string): Promise<string> {
	const plain = decryptKey(await repo.getEncryptedAiKey(userId));
	if (plain) return plain;
	if (process.env.AI_SHARED_KEY_FALLBACK === 'on') {
		const shared = process.env.DASHSCOPE_API_KEY;
		if (shared) return shared;
	}
	const err: AiError = new Error('军师要你自己的钥匙：去设置中心配一个百炼 Key');
	err.status = 402;
	err.code = 'AI_KEY_REQUIRED';
	throw err;
}

/** 可选 model 参数白名单校验：非法 400 */
function checkModel(body: Record<string, unknown>, allowed: string[]): string | null {
	if (body.model === undefined) return null;
	if (typeof body.model !== 'string' || !allowed.includes(body.model)) {
		return `model 必须是白名单之一：${allowed.join(', ')}`;
	}
	return null;
}

/** 从模型原始回复里抠出 reply 点评（抠不到给空串，不阻断主流程） */
function extractReply(raw: string): string {
	const obj = extractJSON(raw);
	return typeof obj?.reply === 'string' ? obj.reply : '';
}

/** >60 条时按（逾期 → 优先级 → 截止日）启发式截取前 60 */
function pickRankCandidates(tasks: Task[], today: string): Task[] {
	if (tasks.length <= RANK_MAX_TASKS) return tasks;
	const sorted = [...tasks].sort((a, b) => {
		const overdueA = a.dueDate !== undefined && a.dueDate < today ? 1 : 0;
		const overdueB = b.dueDate !== undefined && b.dueDate < today ? 1 : 0;
		if (overdueA !== overdueB) return overdueB - overdueA;
		if (PRIORITY_RANK[a.priority] !== PRIORITY_RANK[b.priority]) {
			return PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority];
		}
		const dueA = a.dueDate ?? '9999-12-31';
		const dueB = b.dueDate ?? '9999-12-31';
		return dueA.localeCompare(dueB);
	});
	return sorted.slice(0, RANK_MAX_TASKS);
}

export function createAiRouter(repo: TodoRepo): Router {
	const router = Router();
	// 三期 RAG：知识库检索（构造零副作用；无云库/任何失败在 fetchRelevantContext 内静默降级为 ''）
	const kb = new KbRepo();

	// GET /api/ai/models —— 白名单 + 默认档（前端选模用）
	router.get('/models', (_req: Request, res: Response) => {
		res.json(listModels());
	});

	// POST /api/ai/parse-text —— 碎碎念 → 结构化草稿
	router.post('/parse-text', async (req: Request, res: Response, next) => {
		const body = readBody(req);

		if (typeof body.text !== 'string' || body.text.trim() === '') {
			res.status(400).json({ error: 'text 得先说点什么吧（非空字符串）' });
			return;
		}
		if (body.text.length > PARSE_TEXT_MAX_LENGTH) {
			res.status(400).json({
				error: `text 太长了，${PARSE_TEXT_MAX_LENGTH} 字以内，军师读不完`,
			});
			return;
		}
		const modelError = checkModel(body, getTextModelOptions());
		if (modelError) {
			res.status(400).json({ error: modelError });
			return;
		}

		try {
			const apiKey = await resolveUserKey(repo, requestUserId(req));
			// RAG：主人知识库参考（失败静默为空串，提示词与改造前逐字节一致）
			const kbContext = await fetchRelevantContext(kb, apiKey, requestUserId(req), body.text);
			const raw = await chatJSON(
				apiKey,
				[
					{
						role: 'user',
						content: buildParseTextPrompt(body.text, kbContext || undefined),
					},
				],
				{ model: body.model as string | undefined },
			);
			const { items, dropped } = parseDrafts(raw);
			res.json({ items, reply: extractReply(raw), dropped });
		} catch (err) {
			next(err);
		}
	});

	// POST /api/ai/parse-image —— 识图 → 结构化草稿
	router.post('/parse-image', async (req: Request, res: Response, next) => {
		const body = readBody(req);

		const image = body.image;
		if (
			typeof image !== 'string' ||
			!IMAGE_DATA_URL_PREFIXES.some((prefix) => image.startsWith(prefix))
		) {
			res.status(400).json({
				error: 'image 必须是 data:image/jpeg;base64, 或 data:image/png;base64, 开头的图',
			});
			return;
		}
		const modelError = checkModel(body, getVisionModelOptions());
		if (modelError) {
			res.status(400).json({ error: modelError });
			return;
		}

		try {
			const apiKey = await resolveUserKey(repo, requestUserId(req));
			const raw = await chatVision(apiKey, image, buildParseImagePrompt(), {
				model: body.model as string | undefined,
			});
			const { items, dropped, readText } = parseDrafts(raw);
			res.json({
				items,
				reply: extractReply(raw),
				dropped,
				...(readText ? { readText } : {}),
			});
		} catch (err) {
			next(err);
		}
	});

	// POST /api/ai/rank —— 未完成任务排班
	router.post('/rank', async (req: Request, res: Response, next) => {
		const body = readBody(req);
		const modelError = checkModel(body, getTextModelOptions());
		if (modelError) {
			res.status(400).json({ error: modelError });
			return;
		}

		const userId = requestUserId(req);
		try {
			const openTasks = (await repo.listTasks(userId)).filter((t) => !t.completed);
			if (openTasks.length === 0) {
				res.json({ ranking: [], truncated: false });
				return;
			}

			const today = new Date().toISOString().slice(0, 10);
			const candidates = pickRankCandidates(openTasks, today);
			const truncated = candidates.length < openTasks.length;

			const apiKey = await resolveUserKey(repo, userId);
			// RAG：以候选任务前 10 条标题拼接（截 500 字）为查询（失败静默为空串）
			const rankQuery = candidates
				.slice(0, 10)
				.map((t) => t.title)
				.join('；')
				.slice(0, 500);
			const kbContext = await fetchRelevantContext(kb, apiKey, userId, rankQuery);
			const raw = await chatJSON(
				apiKey,
				[
					{
						role: 'user',
						content: buildRankPrompt(
							candidates.map((t) => ({
								id: t.id,
								title: t.title,
								priority: t.priority,
								dueDate: t.dueDate,
								overdue: t.dueDate !== undefined && t.dueDate < today,
							})),
							kbContext || undefined,
						),
					},
				],
				{ model: body.model as string | undefined },
			);

			const validIds = new Set(openTasks.map((t) => t.id));
			res.json({ ranking: parseRanking(raw, validIds), truncated });
		} catch (err) {
			next(err);
		}
	});

	return router;
}
