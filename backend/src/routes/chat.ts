/**
 * 四期阶段 3：陪伴型 Agent 会话路由。
 * - POST /api/chat/send   发消息（AGENT_STREAM 默认开 → SSE；=off → 整段 JSON）
 * - GET  /api/chat/sessions      会话列表
 * - GET  /api/chat/sessions/:id  会话详情（含最近 40 条消息）
 * - DELETE /api/chat/sessions/:id 删会话（级联删消息）
 * 错误语义零新增：402 AI_KEY_REQUIRED / 既有 AI_KEY_INVALID / 入参 400 / 无云库 503 / 会话归属 404。
 * 归属校验一律 SQL 层 user_id=（ChatRepo 内建）。
 */
import { Router, type Request, type Response } from 'express';
import {
	chatPlain,
	getAgentLoopModel,
	getTextModelOptions,
	type AgentChatMessage,
} from '../ai/client.js';
import { fetchRelevantContext } from '../ai/knowledge.js';
import { hybridSearch } from '../ai/hybrid.js';
import {
	buildAgentSystem,
	buildCareUser,
	CARE_MESSAGE_MAX,
	CARE_SYSTEM,
	SUMMARIZER_PROMPT,
	type CareStats,
} from '../agent/persona.js';
import { runAgent, type AgentResult } from '../agent/loop.js';
import { ChatRepo, type ChatSession, type MessageInput } from '../chat-repo.js';
import { MemoryRepo } from '../memory-repo.js';
import { getDatabaseUrl, withRetry } from '../db.js';
import { readBody } from '../http.js';
import { KbRepo } from '../kb-repo.js';
import type { TodoRepo } from '../repo.js';
import { todayBeijing } from '../beijing.js';
import { flagOff } from '../flags.js';
import { resolveUserKey } from './ai.js';

/** 单条用户消息长度上限（字符），超限 400 */
const MESSAGE_MAX_LENGTH = 2000;

/** 上下文装配的历史消息条数（含本轮刚落库的用户消息） */
const HISTORY_LIMIT = 40;

/** 画像记忆注入条数（以本轮消息为 query 的 hybridSearch top3） */
const MEMORY_TOP_K = 3;

/** msg_count 每越过该倍数当次请求内做一次摘要 */
const SUMMARY_EVERY = 24;

/** 摘要取用的对话文本上限（防长会话撑爆短调用） */
const SUMMARIZE_TRANSCRIPT_MAX = 6000;

/** 摘要落库长度上限 */
const SUMMARY_MAX_CHARS = 300;

/** SSE 心跳间隔（阶段 0 实测 15s 注释帧可保活长连接） */
const HEARTBEAT_MS = 15_000;

/** C5：单一请求级超时预算 265s——卡在 Vercel 函数 300s 硬上限内，贯通 runAgent + maybeSummarize（含降级路径） */
const REQUEST_BUDGET_MS = 265_000;

/** C5：摘要短调用自身超时 20s（叠加在请求预算之上，AbortSignal.any 取先到者） */
const SUMMARIZE_TIMEOUT_MS = 20_000;

/** C5：摘要失败退避重试一次的等待（与 client.ts / rerank.ts 同款 1s） */
const SUMMARIZE_RETRY_BACKOFF_MS = 1_000;

/** 会话 id 必须是 UUID：非 UUID 直进 SQL 会报 22P02 变成 500，前置拦截为 404 语义 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isSessionId(raw: string): boolean {
	return UUID_RE.test(raw);
}

function requestUserId(req: Request): string {
	return (req as unknown as { userId: string }).userId;
}

function requestUserName(req: Request): string {
	return (req as unknown as { username?: string }).username ?? '';
}

/** Express 5 参数类型收窄为单值字符串 */
function routeId(req: Request): string {
	return req.params.id as string;
}

/** 可选 model 参数白名单校验：非法 400（与 routes/ai.ts 同款） */
function checkModel(body: Record<string, unknown>): string | null {
	if (body.model === undefined) return null;
	const allowed = getTextModelOptions();
	if (typeof body.model !== 'string' || !allowed.includes(body.model)) {
		return `model 必须是白名单之一：${allowed.join(', ')}`;
	}
	return null;
}

/** 无云库连接串：503（chat 全家桶都建在 Postgres 表上，本地 JsonRepo 无从谈起） */
function refuseWithoutCloud(res: Response): boolean {
	if (getDatabaseUrl()) return false;
	res.status(503).json({ error: '云库未配置，陪聊服务暂不可用' });
	return true;
}

/** 统一错误体（与 app.ts 错误中间件同构：{ error, code? }） */
function errorPayload(err: unknown): { error: string; code?: string } {
	const e = err as { message?: unknown; code?: unknown } | null;
	const message =
		typeof e?.message === 'string' && e.message !== '' ? e.message : 'Internal server error';
	return typeof e?.code === 'string' ? { error: message, code: e.code } : { error: message };
}

/** SSE 命名事件帧：event: xxx\ndata: {...}\n\n */
function sseEvent(res: Response, event: string, data: unknown): void {
	try {
		res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	} catch {
		// 客户端已断连：静默
	}
}

/** SSE 默认事件帧（最终答复增量）：data: {"delta":"..."}\n\n */
function sseDelta(res: Response, delta: string): void {
	try {
		res.write(`data: ${JSON.stringify({ delta })}\n\n`);
	} catch {
		// 客户端已断连：静默
	}
}

/** 响应结束前批量落库：工具消息（role=tool，trace 原样）+ 军师答复（单语句多值） */
async function persistOutcome(
	chatRepo: ChatRepo,
	sessionId: string,
	result: AgentResult,
): Promise<void> {
	const inputs: MessageInput[] = result.toolTrace.map((t) => ({
		role: 'tool',
		content: JSON.stringify(t),
	}));
	inputs.push({
		role: 'assistant',
		content: result.reply,
		...(result.toolTrace.length > 0 ? { toolCalls: result.toolTrace } : {}),
		tokensIn: result.usageSum.prompt_tokens,
		tokensOut: result.usageSum.completion_tokens,
	});
	await chatRepo.addMessages(sessionId, inputs);
	// C3：msg_count 增量 = 本批真实落库行数（N 条 tool 行 + 1 条 assistant = inputs.length），修原恒 +1 漏计 tool 行的 H3
	await chatRepo.touchSession(sessionId, inputs.length);
}

/**
 * C5：摘要短调用——叠加请求预算 signal + 自身 20s 超时（AbortSignal.any 取先到者），
 * 失败退避 1s 重试一次；若信号已中止（预算耗尽 / 客户端断连）则不再重试，直接抛给上层静默。
 */
async function callSummarizer(
	apiKey: string,
	prompt: AgentChatMessage[],
	signal: AbortSignal,
): Promise<string> {
	const summarizeSignal = AbortSignal.any([signal, AbortSignal.timeout(SUMMARIZE_TIMEOUT_MS)]);
	try {
		const { content } = await chatPlain(apiKey, prompt, { signal: summarizeSignal });
		return content;
	} catch (firstErr) {
		if (summarizeSignal.aborted) throw firstErr;
		await new Promise((resolve) => setTimeout(resolve, SUMMARIZE_RETRY_BACKOFF_MS));
		const { content } = await chatPlain(apiKey, prompt, { signal: summarizeSignal });
		return content;
	}
}

/**
 * msg_count 越过 24 倍数时当次请求内做一次摘要（Vercel 无 waitUntil，必须同步做完）。
 * callSummarizer（预算+20s 超时，退避重试一次）→ setSummary；重试仍失败才静默（摘要不是主流程）。
 */
async function maybeSummarize(
	chatRepo: ChatRepo,
	apiKey: string,
	sessionId: string,
	prevCount: number,
	newCount: number,
	oldSummary: string | null,
	signal: AbortSignal,
): Promise<void> {
	if (Math.floor(newCount / SUMMARY_EVERY) <= Math.floor(prevCount / SUMMARY_EVERY)) return;
	try {
		const rows = await chatRepo.listMessages(sessionId, { limit: HISTORY_LIMIT });
		const transcript = rows
			.filter((r) => r.role !== 'tool')
			.map((r) => `${r.role === 'user' ? '主人' : '军师'}：${r.content}`)
			.join('\n')
			.slice(0, SUMMARIZE_TRANSCRIPT_MAX);
		const summarizePrompt: AgentChatMessage[] = [
			{ role: 'system', content: SUMMARIZER_PROMPT },
			{
				role: 'user',
				content: `${oldSummary ? `旧摘要：${oldSummary}

` : ''}最近对话：
${transcript}

请输出压缩后的摘要。`,
			},
		];
		const content = await callSummarizer(apiKey, summarizePrompt, signal);
		const summary = content.trim();
		if (summary !== '') await chatRepo.setSummary(sessionId, summary.slice(0, SUMMARY_MAX_CHARS));
	} catch {
		// C5：callSummarizer 已退避重试一次仍失败才走到这里——静默（摘要非主流程，绝不阻断响应）。
		// 原"下轮越界会再试"注释不成立：摘要仅在 msg_count 跨越 24 倍数时触发，并非每轮都跑。
	}
}

export function createChatRouter(repo: TodoRepo): Router {
	const router = Router();
	// 构造零副作用（与 routes/ai.ts 的 KbRepo 同款）；DB 缺失在 refuseWithoutCloud 前置拦截
	const chatRepo = new ChatRepo();
	const kb = new KbRepo();
	const memoryRepo = new MemoryRepo();

	// POST /api/chat/send —— 发消息：SSE 流式（默认）或整段 JSON（AGENT_STREAM=off）
	router.post('/send', async (req: Request, res: Response, next) => {
		const userId = requestUserId(req);
		const body = readBody(req);

		// 入参校验（流开启前失败一律普通 JSON，零新错误码）
		if (typeof body.message !== 'string' || body.message.trim() === '') {
			res.status(400).json({ error: 'message 得先说点什么吧（非空字符串）' });
			return;
		}
		if (body.message.length > MESSAGE_MAX_LENGTH) {
			res.status(400).json({
				error: `message 太长了，${MESSAGE_MAX_LENGTH} 字以内，军师读不完`,
			});
			return;
		}
		if (body.sessionId !== undefined && typeof body.sessionId !== 'string') {
			res.status(400).json({ error: 'sessionId 得是字符串' });
			return;
		}
		const modelError = checkModel(body);
		if (modelError) {
			res.status(400).json({ error: modelError });
			return;
		}
		if (refuseWithoutCloud(res)) return;

		// SSE 开启后置位：此后的失败一律走 event: error 帧（普通 JSON 已来不及）
		let streamStarted = false;
		const writeSseError = (err: unknown): void => {
			sseEvent(res, 'error', errorPayload(err));
			res.end();
		};

		try {
			const apiKey = await resolveUserKey(repo, userId);

			// 会话：给了 sessionId 就校验归属（他人/不存在 → 404）；没给就新建（标题取消息前 30 字）
			let session: ChatSession;
			if (typeof body.sessionId === 'string' && body.sessionId !== '') {
				if (!isSessionId(body.sessionId)) {
					res.status(404).json({ error: `session not found: ${body.sessionId}` });
					return;
				}
				const found = await chatRepo.getSession(userId, body.sessionId);
				if (!found) {
					res.status(404).json({ error: `session not found: ${body.sessionId}` });
					return;
				}
				session = found;
			} else {
				session = await chatRepo.createSession(userId, body.message.trim().slice(0, 30));
			}

			// C5：请求级超时预算 + 客户端断连信号，AbortSignal.any 合成后贯通整条链路（off/SSE 两路共用）
			const budget = AbortSignal.timeout(REQUEST_BUDGET_MS);
			const disconnect = new AbortController();
			res.on('close', () => disconnect.abort());
			const requestSignal = AbortSignal.any([budget, disconnect.signal]);

			// 用户消息落库 + 触达（msg_count += 本批真实行数，见 persistOutcome）
			await chatRepo.addMessage(session.id, { role: 'user', content: body.message });
			await chatRepo.touchSession(session.id);
			// prevCount = 落库用户消息并 +1 触达后的会话计数；newCount 在 persistOutcome 后按本批真实行数（含 tool 行）累加，供 SUMMARY_EVERY 节奏判定
			const prevCount = session.msgCount + 1;

			// 装配上下文：最近 40 条（含本轮用户消息；tool 行仅作展示不进模型上下文）
			const history = await chatRepo.listMessages(session.id, { limit: HISTORY_LIMIT });

			// 注入画像记忆（top3）+ 知识库段（fetchRelevantContext 复用，失败静默空串）
			const [memoryHits, kbContext] = await Promise.all([
				hybridSearch('memory', { apiKey, userId, query: body.message }, MEMORY_TOP_K).catch(
					() => [],
				),
				fetchRelevantContext(kb, apiKey, userId, body.message),
			]);
			const memoryContext = memoryHits.map((h) => `- ${h.content}`).join('\n');

			const messages: AgentChatMessage[] = [
				{
					role: 'system',
					content: buildAgentSystem({
						userName: requestUserName(req),
						kbContext: kbContext || undefined,
						memoryContext: memoryContext || undefined,
					}),
				},
			];
			if (session.summary) {
				messages.push({ role: 'system', content: `【前情提要】${session.summary}` });
			}
			for (const row of history) {
				if (row.role === 'tool') continue;
				messages.push({ role: row.role, content: row.content });
			}

			const runDeps = {
				apiKey,
				userId,
				repo,
				messages,
				...(typeof body.model === 'string' ? { model: body.model } : {}),
			};

			// AGENT_STREAM=off 逃生门：整段 JSON
			if (flagOff('AGENT_STREAM')) {
				const result = await runAgent({ ...runDeps, signal: requestSignal });
				await persistOutcome(chatRepo, session.id, result);
				await maybeSummarize(
					chatRepo,
					apiKey,
					session.id,
					prevCount,
					prevCount + result.toolTrace.length + 1,
					session.summary,
					requestSignal,
				);
				res.json({
					sessionId: session.id,
					reply: result.reply,
					toolTrace: result.toolTrace,
					// C6 契约：off 逃生门整段 JSON 的 usage 也内置 model（与 SSE done 帧同形）
					usage: { ...result.usageSum, model: result.finalModel },
				});
				return;
			}

			// SSE 流式：headers 先落（flushHeaders 立即打通），此后进 error 帧通道
			res.status(200);
			res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
			res.setHeader('Cache-Control', 'no-cache');
			res.setHeader('Connection', 'keep-alive');
			// Vercel/反向代理缓冲关闭（阶段 0 实测透传可用，防御性带上）
			res.setHeader('X-Accel-Buffering', 'no');
			res.flushHeaders();
			streamStarted = true;

			const heartbeat = setInterval(() => {
				try {
					res.write(': ping\n\n');
				} catch {
					// 客户端已断连：静默（finally 里清理）
				}
			}, HEARTBEAT_MS);
			try {
				const result = await runAgent({
					...runDeps,
					signal: requestSignal,
					onEvent: (event) => sseEvent(res, 'tool', event),
					onDelta: (delta) => sseDelta(res, delta),
				});
				// Vercel 无 waitUntil：落库/触达/摘要全部在响应结束前同步做完
				await persistOutcome(chatRepo, session.id, result);
				await maybeSummarize(
					chatRepo,
					apiKey,
					session.id,
					prevCount,
					prevCount + result.toolTrace.length + 1,
					session.summary,
					requestSignal,
				);
				sseEvent(res, 'done', {
					sessionId: session.id,
					// C6 契约：done 帧 usage 内置 model = 末轮真实模型（deps.model ?? getDefaultTextModel）
					usage: { ...result.usageSum, model: result.finalModel },
					toolTrace: result.toolTrace,
				});
			} finally {
				clearInterval(heartbeat);
			}
			res.end();
		} catch (err) {
			if (streamStarted) writeSseError(err);
			else next(err);
		}
	});

	// GET /api/chat/sessions —— 会话列表（按最近活跃倒序）
	router.get('/sessions', async (req: Request, res: Response, next) => {
		if (refuseWithoutCloud(res)) return;
		try {
			res.json(await chatRepo.listSessions(requestUserId(req)));
		} catch (err) {
			next(err);
		}
	});

	// GET /api/chat/sessions/:id —— 会话详情 + 最近 40 条消息（归属校验 SQL 层 user_id=）
	router.get('/sessions/:id', async (req: Request, res: Response, next) => {
		if (refuseWithoutCloud(res)) return;
		const userId = requestUserId(req);
		const id = routeId(req);
		if (!isSessionId(id)) {
			res.status(404).json({ error: `session not found: ${id}` });
			return;
		}
		try {
			const session = await chatRepo.getSession(userId, id);
			if (!session) {
				res.status(404).json({ error: `session not found: ${id}` });
				return;
			}
			const messages = await chatRepo.listMessages(id, { limit: HISTORY_LIMIT });
			// 四期阶段7（加性）：会话累计 token 用量（单条 SQL SUM），供前端换算「本次对话约 ¥x.xxxx」。
			// 既有字段（展开的 session 与 messages）一字不动，老前端读到多出来的 usage 也不受影响。
			const usage = await chatRepo.sumUsage(id);
			res.json({ ...session, messages, usage });
		} catch (err) {
			next(err);
		}
	});

	// DELETE /api/chat/sessions/:id —— 删会话（FK 级联删消息）；他人/不存在 404
	router.delete('/sessions/:id', async (req: Request, res: Response, next) => {
		if (refuseWithoutCloud(res)) return;
		const userId = requestUserId(req);
		const id = routeId(req);
		if (!isSessionId(id)) {
			res.status(404).json({ error: `session not found: ${id}` });
			return;
		}
		try {
			const deleted = await chatRepo.deleteSession(userId, id);
			if (!deleted) {
				res.status(404).json({ error: `session not found: ${id}` });
				return;
			}
			res.status(204).end();
		} catch (err) {
			next(err);
		}
	});

	// GET /api/chat/memories —— C6：当前用户画像记忆列表（memoryRepo.list，limit 50）；无云库 503
	router.get('/memories', async (req: Request, res: Response, next) => {
		if (refuseWithoutCloud(res)) return;
		try {
			res.json(await memoryRepo.list(requestUserId(req), { limit: 50 }));
		} catch (err) {
			next(err);
		}
	});

	// DELETE /api/chat/memories/:id —— C6：删一条记忆；成功 204，非本人/不存在 404（语义同 routes/kb.ts DELETE /items/:id）
	router.delete('/memories/:id', async (req: Request, res: Response, next) => {
		if (refuseWithoutCloud(res)) return;
		const userId = requestUserId(req);
		const id = routeId(req);
		// 记忆 id 必须是 UUID：非 UUID 直进 SQL 会报 22P02 变成 500，前置拦截为 404 语义（复用会话 id 的 UUID 校验）
		if (!isSessionId(id)) {
			res.status(404).json({ error: `memory not found: ${id}` });
			return;
		}
		try {
			const deleted = await memoryRepo.delete(userId, id);
			if (!deleted) {
				res.status(404).json({ error: '这条记忆不存在，或者不是你的' });
				return;
			}
			res.status(204).end();
		} catch (err) {
			next(err);
		}
	});

	// GET /api/chat/care —— 四期阶段6 主动关怀（懒触发）。
	// 距上次生成 ≥24h 才产出：确定性统计（逾期/今日/近7日完成）+ 一次快模型（qwen-flash）关怀文案，落 last_care_at。
	// 失败静默且零新增错误语义：无云库/无钥匙/钥匙失效/LLM 超时·报错/DB 报错/空文案，一律 200 { care: null }，
	// 异常写 console.error 便于诊断，失败不落 last_care_at（下轮可重试）。AI_CARE=off 逃生门同款直返 null。
	router.get('/care', async (req: Request, res: Response) => {
		// 距上次关怀不足该间隔即命中缓存：仅 1 次 DB 判定，不查任务、不调 LLM
		const CARE_INTERVAL_MS = 24 * 60 * 60 * 1000;
		const silent = (): void => {
			if (!res.headersSent) res.status(200).json({ care: null });
		};
		// AI_CARE=off 逃生门（与 AI_AGENT/AI_HYBRID/AI_RERANK/AI_RAG 同款读法）
		if (flagOff('AI_CARE')) return silent();
		// 无云库连接串：本地 JsonRepo 无 users 表可查，静默降级（主动关怀是被动增益，绝不弹 503）
		if (!getDatabaseUrl()) return silent();
		const userId = requestUserId(req);
		try {
			// 单次 DB 查询：读 last_care_at（缓存判定）+ display_name/motto（关怀文案素材）
			const rows = (await withRetry(
				(sql) => sql`SELECT last_care_at, display_name, motto FROM users WHERE id = ${userId}`,
			)) as Array<Record<string, unknown>>;
			if (rows.length === 0) return silent();
			const lastCareAt = rows[0].last_care_at as string | null;
			if (lastCareAt) {
				const elapsed = Date.now() - new Date(lastCareAt).getTime();
				if (Number.isFinite(elapsed) && elapsed < CARE_INTERVAL_MS) return silent();
			}

			// 确定性统计（全部按当前 userId 隔离）：沿用仓库既有 due_date 文本比较约定（TEXT 列 'YYYY-MM-DD'）
			// 五期口径说明：
			// - overdue/today 只统计有 dueDate 的未完成任务；每日任务通常无 dueDate，
			//   会被 `t.dueDate !== undefined` 天然跳过、不进 overdue/today 统计——符合预期。
			// - doneWeek 改用 repo.countRecentCompletions（UNION 查询）：每日任务查 task_completions
			//   真实完成记录 + 一次性任务保留近似支路（completed=true 且 updated_at 落近 7 日窗口）。
			//   原近似（仅看 completed 粘性 true + updated_at）对每日任务会系统性少计——
			//   昨天打过卡今天没打时 completed 已派生为 false，关怀文案会错报「近 7 日完成 0 项」。
			const tasks = await repo.listTasks(userId);
			const today = todayBeijing();
			const stats: CareStats = { overdue: 0, today: 0, doneWeek: 0 };
			for (const t of tasks) {
				if (!t.completed && t.dueDate !== undefined) {
					if (t.dueDate < today) stats.overdue += 1;
					else if (t.dueDate === today) stats.today += 1;
				}
			}
			// doneWeek：下沉到 repo 层的 UNION 聚合查询（1 次额外往返，在 24h 缓存门的慢路径上不可感知）
			// 窗口口径（评审修复轮 M5）：repo 侧每日支路是**闭区间** `tc.day >= sinceDay`，故回退 6 天取 today-6，
			// 含今天恰好 7 个北京日（today-6 .. today）；原回退 7 天会覆盖 8 个北京日，与文案「近 7 日」不符。
			// 北京时间恒为 UTC+8 无夏令时，Date.now() - 6*24h 再归一即精确的 today-6，不引入新的 off-by-one。
			// 一次性支路的 `updated_at >= now() - interval '7 days'` 近似按评审结论保持不动。
			const weekStartDay = todayBeijing(Date.now() - 6 * 24 * 60 * 60 * 1000);
			stats.doneWeek = await repo.countRecentCompletions(userId, weekStartDay);

			// 钥匙：无钥匙/失效会抛既有 AiError（402/400）→ 被本 catch 收敛为静默 null，绝不外泄错误语义
			const apiKey = await resolveUserKey(repo, userId);
			const { content } = await chatPlain(
				apiKey,
				[
					{ role: 'system', content: CARE_SYSTEM },
					{
						role: 'user',
						content: buildCareUser(stats, {
							displayName: rows[0].display_name as string | null,
							motto: rows[0].motto as string | null,
						}),
					},
				],
				// 快模型：与 Agent 循环同款解析路径（默认取文本白名单最低档 qwen-flash，AGENT_LOOP_MODEL 可覆盖）
				{ model: getAgentLoopModel() },
			);
			const message = content.trim();
			// 空文案：不落 last_care_at，下轮重试
			if (message === '') return silent();

			// 落库 last_care_at（Vercel 无 waitUntil，必须在 res 结束前完成）；generatedAt 取自 DB 时钟
			const upd = (await withRetry(
				(sql) =>
					sql`UPDATE users SET last_care_at = now() WHERE id = ${userId} RETURNING last_care_at`,
			)) as Array<Record<string, unknown>>;
			const generatedAt =
				upd.length > 0
					? new Date(upd[0].last_care_at as string).toISOString()
					: new Date().toISOString();
			res.status(200).json({
				care: { message: message.slice(0, CARE_MESSAGE_MAX), stats, generatedAt },
			});
		} catch (err) {
			// 失败静默：任何异常都不给用户弹错，写日志便于诊断，且不落 last_care_at
			console.error('[chat/care] 主动关怀静默降级:', err);
			silent();
		}
	});

	return router;}
