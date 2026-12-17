import { Router, type Request, type Response } from 'express';
import type { Task } from '@todo/shared';
import { generateText } from 'ai';
import {
	chatJSON,
	chatVision,
	getDefaultTextModel,
	getTextModelOptions,
	getVisionModelOptions,
	listModels,
	SYSTEM_PROMPT,
	TEXT_TIMEOUT_MS,
} from '../ai/client.js';
import { createDashscopeProvider, mapAiSdkError } from '../ai/provider.js';
import { getAsrModelOptions, getDefaultAsrModel, transcribe } from '../ai/asr.js';
import { fetchRelevantContext } from '../ai/knowledge.js';
import { authorizeAiCall, estimateAiCostFromTexts, recordAiUsage } from '../ai/quota.js';
import { listSkillCatalog } from '../agent/skills.js';
import { buildTodayFocus, buildWeeklyReview } from '../execution-assistant.js';
import { resolveUserKey } from '../ai/user-key.js';
import { extractJSON, parseDrafts, parseRanking } from '../ai/parse.js';
import { buildParseImagePrompt, buildParseTextPrompt, buildRankPrompt } from '../ai/prompts.js';
import { readBody } from '../http.js';
import { KbRepo } from '../kb-repo.js';
import type { TodoRepo } from '../repo.js';
import { todayBeijing } from '../beijing.js';
import { flagOff } from '../flags.js';

/** 文本拆解输入上限（字符数），超限 400 */
const PARSE_TEXT_MAX_LENGTH = 2000;

/** rank 参与排班的任务上限，超出按启发式截取 */
const RANK_MAX_TASKS = 60;

/** 识图 dataUrl 白名单前缀 */
const IMAGE_DATA_URL_PREFIXES = ['data:image/jpeg;base64,', 'data:image/png;base64,'];

/** 四期阶段7 语音转写：data URL 前缀只放行 wav（其余格式上游不收，前端也不会产出） */
const AUDIO_DATA_URL_PREFIX = 'data:audio/wav;base64,';

/**
 * base64 长度硬顶：60s × 16000Hz × 2Byte = 1.92MB → base64 ≈ 2.56M 字符；
 * 取 3.5M 字符（约 82 秒音频）作上限，既给前端 60s 限制留余量，
 * 又稳落在 /api/ai 已挂的 express.json({ limit: '4mb' }) 与 Vercel 4.5MB 请求体硬上限之内。
 */
const TRANSCRIBE_BASE64_MAX = 3_500_000;

/** base64 长度下限：44 字节 WAV 头编码后约 60 字符，低于此等于压根没录到声音 */
const TRANSCRIBE_BASE64_MIN = 64;

/** 文案里的录音时长上限（与前端 useVoiceInput 的 MAX_RECORD_SECONDS 对齐） */
const TRANSCRIBE_MAX_SECONDS = 60;

/** 合法 base64 字符集（允许尾部 = 填充；data URL 前缀已在前面剥离） */
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const PRIORITY_RANK: Record<Task['priority'], number> = { low: 1, medium: 2, high: 3 };

function requestUserId(req: Request): string {
	return (req as unknown as { userId: string }).userId;
}

/**
 * 二期阶段 1：解析当前用户的百炼钥匙。
 * 优先级：用户自带钥匙（解密）→ 运维兜底开关（AI_SHARED_KEY_FALLBACK=on 时用共享钥匙）→ 402。
 * 不用 401：避免前端把业务错误误判为登录失效而登出。
 */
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

/** >60 条时按（逾期 → 每日加权 → 优先级 → 截止日）启发式截取前 60 */
function pickRankCandidates(tasks: Task[], today: string): Task[] {
	if (tasks.length <= RANK_MAX_TASKS) return tasks;
	const sorted = [...tasks].sort((a, b) => {
		const overdueA = a.dueDate !== undefined && a.dueDate < today ? 1 : 0;
		const overdueB = b.dueDate !== undefined && b.dueDate < today ? 1 : 0;
		if (overdueA !== overdueB) return overdueB - overdueA;
		// 五期：每日任务加权——每日任务通常无 dueDate，被 '9999-12-31' 沉底且 overdue 恒 0，
		// 开放任务 >60 时必被截掉，军师会系统性忽略用户的每日习惯。在逾期之后、优先级之前插入一档。
		const dailyA = a.recurrence === 'daily' ? 1 : 0;
		const dailyB = b.recurrence === 'daily' ? 1 : 0;
		if (dailyA !== dailyB) return dailyB - dailyA;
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

	// GET /api/ai/skills —— 渐进式披露 Agent Skills 目录
	router.get('/skills', (_req: Request, res: Response) => {
		res.json(flagOff('AI_SKILLS') ? [] : listSkillCatalog());
	});

	// POST /api/ai/today-focus —— P1：今日最重要的三件事（无 Key 自动确定性降级）
	router.post('/today-focus', async (req: Request, res: Response, next) => {
		const body = readBody(req);
		const modelError = checkModel(body, getTextModelOptions());
		if (modelError) {
			res.status(400).json({ error: modelError });
			return;
		}
		try {
			res.json(
				await buildTodayFocus(repo, requestUserId(req), {
					model: body.model as string | undefined,
				}),
			);
		} catch (err) {
			next(err);
		}
	});

	// POST /api/ai/weekly-review —— P1：近 7 日每周复盘（支持无 Key 确定性降级与记忆沉淀）
	router.post('/weekly-review', async (req: Request, res: Response, next) => {
		const body = readBody(req);
		const modelError = checkModel(body, getTextModelOptions());
		if (modelError) {
			res.status(400).json({ error: modelError });
			return;
		}
		try {
			res.json(
				await buildWeeklyReview(repo, requestUserId(req), {
					model: body.model as string | undefined,
					saveMemory: body.saveMemory === true,
				}),
			);
		} catch (err) {
			next(err);
		}
	});

	// POST /api/ai/parse-text —— 碎碎念 → 结构化草稿
	//
	// 任务 #83 PoC：本端点已迁移到 Vercel AI SDK 的 generateText，作为渐进式引入的首个验证点。
	// 迁移边界（严格对齐既有语义，零行为差异）：
	// - system 提示词沿用 client.ts 导出的 SYSTEM_PROMPT（"只输出合法 JSON"），
	//   保证上游收到的 messages 与既有 chatJSON 逐字节等价（chatJSON 内部也是把它拼到 messages[0]）。
	// - 未启用 response_format=json_object：@ai-sdk/openai v4 未直接暴露该 providerOption，
	//   且 parseDrafts → extractJSON 管线已能剥 markdown 围栏 + 截取首个平衡 {...} 片段，
	//   qwen-plus 在此系统提示词下稳定返回 JSON，功能等价（若后续实测出漂移，
	//   可通过 createOpenAI({ fetch }) 注入 response_format 或改用 generateObject + zod schema）。
	// - 超时 20s（TEXT_TIMEOUT_MS）+ maxRetries:1，与 client.ts callChat 的重试骨架逐条对齐。
	// - 错误经 mapAiSdkError 映射为既有 AiError（400 AI_KEY_INVALID / 502 上游 / 504 超时），
	//   next(err) 后由 app.ts 全局错误中间件按既有契约生成响应，前端 UX 零变化。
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
			const userId = requestUserId(req);
			const { apiKey, usedSharedKey } = await authorizeAiCall(repo, userId, 'parse_text');
			const started = Date.now();
			// RAG：主人知识库参考（失败静默为空串，提示词与改造前逐字节一致）
			const kbContext = await fetchRelevantContext(kb, apiKey, userId, body.text, {
				mode: 'parse_text',
			});
			const modelId = (body.model as string | undefined) ?? getDefaultTextModel();
			// 用户钥匙 → provider 工厂 → 具体模型（客户端传的 model 已过白名单校验）
			const model = createDashscopeProvider(apiKey).chat(modelId);
			const result = await generateText({
				model,
				system: SYSTEM_PROMPT,
				prompt: buildParseTextPrompt(body.text, kbContext || undefined),
				abortSignal: AbortSignal.timeout(TEXT_TIMEOUT_MS),
				maxRetries: 1,
			});
			const { items, dropped } = parseDrafts(result.text);
			await recordAiUsage({
				userId,
				feature: 'parse_text',
				model: modelId,
				usedSharedKey,
				tokensIn: result.usage?.inputTokens,
				tokensOut: result.usage?.outputTokens,
				latencyMs: Date.now() - started,
				status: 'ok',
			});
			res.json({ items, reply: extractReply(result.text), dropped, aiGenerated: true });
		} catch (err) {
			// AI SDK 错误（APICallError / TimeoutError）→ 既有 AiError 语义；非 AI SDK 错误原样透传
			next(mapAiSdkError(err));
		}
	});

	// POST /api/ai/parse-image —— 识图 → 结构化草稿
	router.post('/parse-image', async (req: Request, res: Response, next) => {
		if (flagOff('AI_IMAGE_PARSE')) {
			res.status(503).json({ error: '识图拆解功能暂未开放（AI_IMAGE_PARSE=off）' });
			return;
		}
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
			const userId = requestUserId(req);
			const auth = await authorizeAiCall(repo, userId, 'parse_image');
			const visionModel =
				(body.model as string | undefined) ?? getVisionModelOptions()[0] ?? 'qwen-vl-plus';
			const promptText = buildParseImagePrompt();
			const started = Date.now();
			let raw = '';
			try {
				raw = await chatVision(auth.apiKey, image, promptText, {
					model: visionModel,
				});
				const est = estimateAiCostFromTexts(promptText, raw);
				await recordAiUsage({
					userId,
					feature: 'parse_image',
					model: visionModel,
					usedSharedKey: auth.usedSharedKey,
					reservationId: auth.reservationId,
					tokensIn: est.tokensIn + 1024,
					tokensOut: est.tokensOut,
					latencyMs: Date.now() - started,
					status: 'ok',
				});
			} catch (err) {
				await recordAiUsage({
					userId,
					feature: 'parse_image',
					model: visionModel,
					usedSharedKey: auth.usedSharedKey,
					reservationId: auth.reservationId,
					latencyMs: Date.now() - started,
					status: 'failed',
					errorCode: (err as { code?: string })?.code,
				});
				throw err;
			}
			const { items, dropped, readText } = parseDrafts(raw);
			res.json({
				items,
				reply: extractReply(raw),
				dropped,
				aiGenerated: true,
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

			const today = todayBeijing();
			const candidates = pickRankCandidates(openTasks, today);
			const truncated = candidates.length < openTasks.length;

			const auth = await authorizeAiCall(repo, userId, 'rank');
			const started = Date.now();
			const rankQuery = candidates
				.slice(0, 10)
				.map((t) => t.title)
				.join('；')
				.slice(0, 500);
			const kbContext = await fetchRelevantContext(kb, auth.apiKey, userId, rankQuery, {
				mode: 'rank',
			});
			const modelId = (body.model as string | undefined) ?? getDefaultTextModel();
			const rankPrompt = buildRankPrompt(
				candidates.map((t) => ({
					id: t.id,
					title: t.title,
					priority: t.priority,
					dueDate: t.dueDate,
					overdue: t.dueDate !== undefined && t.dueDate < today,
				})),
				kbContext || undefined,
			);
			let raw = '';
			try {
				raw = await chatJSON(auth.apiKey, [{ role: 'user', content: rankPrompt }], {
					model: body.model as string | undefined,
				});
				const est = estimateAiCostFromTexts(rankPrompt, raw);
				await recordAiUsage({
					userId,
					feature: 'rank',
					model: modelId,
					usedSharedKey: auth.usedSharedKey,
					reservationId: auth.reservationId,
					tokensIn: est.tokensIn,
					tokensOut: est.tokensOut,
					latencyMs: Date.now() - started,
					status: 'ok',
				});
			} catch (err) {
				await recordAiUsage({
					userId,
					feature: 'rank',
					model: modelId,
					usedSharedKey: auth.usedSharedKey,
					reservationId: auth.reservationId,
					latencyMs: Date.now() - started,
					status: 'failed',
					errorCode: (err as { code?: string })?.code,
				});
				throw err;
			}

			const validIds = new Set(openTasks.map((t) => t.id));
			res.json({ ranking: parseRanking(raw, validIds), truncated, aiGenerated: true });
		} catch (err) {
			next(err);
		}
	});

	// POST /api/ai/transcribe —— 四期阶段7 语音输入：base64 WAV(16kHz/mono/16bit) → 文字。
	// 响应契约：200 { "text": string }（识别为空回 { "text": "" }，不是错误）。
	// 错误语义零新增：400 音频非法/超长/模型越界（含 AI_KEY_INVALID）、402 AI_KEY_REQUIRED、
	// 503 上游异常或 AI_ASR=off 逃生门、504 上游超时。
	// body 体积：/api/ai 挂载时已是 express.json({ limit: '4mb' })，60s 录音 base64 ≈2.56MB，
	// 故本端点无需改动 app.ts 的全局/路由级限制（最小侵入），且不超过 Vercel 4.5MB。
	router.post('/transcribe', async (req: Request, res: Response, next) => {
		// AI_ASR=off 逃生门（与 AI_RAG/AI_HYBRID/AI_RERANK/AI_CARE 同款读法）：503 静默降级
		if (flagOff('AI_ASR')) {
			res.status(503).json({ error: '语音输入今天歇工（AI_ASR=off），先手打吧 ⌨️' });
			return;
		}
		const body = readBody(req);

		const raw = body.audio;
		if (typeof raw !== 'string' || raw.trim() === '') {
			res.status(400).json({ error: 'audio 得先录一段吧（base64 WAV 非空字符串）' });
			return;
		}
		// 容忍 data:audio/wav;base64, 前缀形态（前端传纯 base64，此处只做防御性剥离）
		let base64 = raw.trim();
		if (base64.startsWith('data:')) {
			if (!base64.startsWith(AUDIO_DATA_URL_PREFIX)) {
				res.status(400).json({ error: 'audio 必须是 data:audio/wav;base64, 开头的录音' });
				return;
			}
			base64 = base64.slice(AUDIO_DATA_URL_PREFIX.length);
		}
		if (base64.length > TRANSCRIBE_BASE64_MAX) {
			res.status(400).json({
				error: `录音太长了，${TRANSCRIBE_MAX_SECONDS} 秒以内，军师记不住`,
			});
			return;
		}
		if (base64.length < TRANSCRIBE_BASE64_MIN || !BASE64_RE.test(base64)) {
			res.status(400).json({ error: 'audio 不是合法的 base64 录音，军师解码翻车了 🫠' });
			return;
		}
		const modelError = checkModel(body, getAsrModelOptions());
		if (modelError) {
			res.status(400).json({ error: modelError });
			return;
		}

		try {
			const userId = requestUserId(req);
			const { apiKey, usedSharedKey } = await authorizeAiCall(repo, userId, 'asr');
			const started = Date.now();
			const modelId = (body.model as string | undefined) ?? getDefaultAsrModel();
			const result = await transcribe(apiKey, base64, {
				model: body.model as string | undefined,
			});
			await recordAiUsage({
				userId,
				feature: 'asr',
				model: modelId,
				usedSharedKey,
				tokensIn: result.usage?.inputTokens,
				tokensOut: result.usage?.outputTokens,
				latencyMs: Date.now() - started,
				status: 'ok',
			});
			res.json({ text: result.text });
		} catch (err) {
			next(err);
		}
	});

	return router;
}
