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
import { chatPlain, getTextModelOptions, type AgentChatMessage } from '../ai/client.js';
import { fetchRelevantContext } from '../ai/knowledge.js';
import { hybridSearch } from '../ai/hybrid.js';
import { buildAgentSystem, SUMMARIZER_PROMPT } from '../agent/persona.js';
import { runAgent, type AgentResult } from '../agent/loop.js';
import { ChatRepo, type ChatSession, type MessageInput } from '../chat-repo.js';
import { getDatabaseUrl } from '../db.js';
import { readBody } from '../http.js';
import { KbRepo } from '../kb-repo.js';
import type { TodoRepo } from '../repo.js';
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
	await chatRepo.touchSession(sessionId);
}

/**
 * msg_count 越过 24 倍数时当次请求内做一次摘要（Vercel 无 waitUntil，必须同步做完）。
 * chatPlain 短调用 → setSummary；任何失败静默（摘要不是主流程）。
 */
async function maybeSummarize(
	chatRepo: ChatRepo,
	apiKey: string,
	sessionId: string,
	prevCount: number,
	newCount: number,
	oldSummary: string | null,
): Promise<void> {
	if (Math.floor(newCount / SUMMARY_EVERY) <= Math.floor(prevCount / SUMMARY_EVERY)) return;
	try {
		const rows = await chatRepo.listMessages(sessionId, { limit: HISTORY_LIMIT });
		const transcript = rows
			.filter((r) => r.role !== 'tool')
			.map((r) => `${r.role === 'user' ? '主人' : '军师'}：${r.content}`)
			.join('\n')
			.slice(0, SUMMARIZE_TRANSCRIPT_MAX);
		const { content } = await chatPlain(apiKey, [
			{ role: 'system', content: SUMMARIZER_PROMPT },
			{
				role: 'user',
				content: `${oldSummary ? `旧摘要：${oldSummary}

` : ''}最近对话：
${transcript}

请输出压缩后的摘要。`,
			},
		]);
		const summary = content.trim();
		if (summary !== '') await chatRepo.setSummary(sessionId, summary.slice(0, SUMMARY_MAX_CHARS));
	} catch {
		// 失败静默：下轮越界会再试
	}
}

export function createChatRouter(repo: TodoRepo): Router {
	const router = Router();
	// 构造零副作用（与 routes/ai.ts 的 KbRepo 同款）；DB 缺失在 refuseWithoutCloud 前置拦截
	const chatRepo = new ChatRepo();
	const kb = new KbRepo();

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

			// 用户消息落库 + 触达（msg_count +1）
			await chatRepo.addMessage(session.id, { role: 'user', content: body.message });
			await chatRepo.touchSession(session.id);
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
			if (process.env.AGENT_STREAM === 'off') {
				const result = await runAgent(runDeps);
				await persistOutcome(chatRepo, session.id, result);
				await maybeSummarize(
					chatRepo,
					apiKey,
					session.id,
					prevCount,
					prevCount + 1,
					session.summary,
				);
				res.json({
					sessionId: session.id,
					reply: result.reply,
					toolTrace: result.toolTrace,
					usage: result.usageSum,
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
			const abort = new AbortController();
			res.on('close', () => abort.abort());

			try {
				const result = await runAgent({
					...runDeps,
					signal: abort.signal,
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
					prevCount + 1,
					session.summary,
				);
				sseEvent(res, 'done', {
					sessionId: session.id,
					usage: result.usageSum,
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
			res.json({ ...session, messages });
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

	return router;
}
