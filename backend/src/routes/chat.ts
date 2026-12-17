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
import { chatPlain, getAgentLoopModel, getTextModelOptions } from '../ai/client.js';
import { buildCareUser, CARE_MESSAGE_MAX, CARE_SYSTEM, type CareStats } from '../agent/persona.js';
import { ChatService } from '../chat/service.js';
import { ChatTurnRepo, turnRequestHash, type TurnView } from '../chat/turn-repo.js';
import { HISTORY_LIMIT } from '../chat/context.js';
import { authorizeAiCall, estimateAiCostFromTexts, recordAiUsage } from '../ai/quota.js';
import { MemoryRepo } from '../memory-repo.js';
import { getDatabaseUrl, withRetry } from '../db.js';
import { readBody } from '../http.js';
import type { TodoRepo } from '../repo.js';
import { todayBeijing } from '../beijing.js';
import { flagOff } from '../flags.js';
import { recordAiSignal } from '../observability.js';

/** 单条用户消息长度上限（字符），超限 400 */
const MESSAGE_MAX_LENGTH = 2000;

/** SSE 心跳间隔（阶段 0 实测 15s 注释帧可保活长连接） */
const HEARTBEAT_MS = 15_000;

/** C5：单一请求级超时预算 265s——卡在 Vercel 函数 300s 硬上限内，贯通 runAgent + maybeSummarize（含降级路径） */
const REQUEST_BUDGET_MS = 265_000;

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

/** 无云库连接串或本地 JSON 模式：503（chat 全家桶都建在 Postgres 表上，本地 JsonRepo 无从谈起） */
function refuseWithoutCloud(res: Response): boolean {
	if (getDatabaseUrl()) return false;
	res.status(503).json({ error: '云库未配置，陪聊服务暂不可用' });
	return true;
}

const careInFlight = new Map<string, Promise<void>>();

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

export function createChatRouter(repo: TodoRepo): Router {
	const router = Router();
	const service = new ChatService(repo);
	const chatRepo = service.chatRepo;
	const memoryRepo = new MemoryRepo();
	let turns: ChatTurnRepo | undefined;
	const turnRepo = () => (turns ??= new ChatTurnRepo());

	router.get('/turns/:id', async (req: Request, res: Response, next) => {
		if (refuseWithoutCloud(res)) return;
		const id = routeId(req);
		if (!UUID_RE.test(id)) return res.status(404).json({ error: '回合不存在' });
		try {
			const turn = await turnRepo().get(requestUserId(req), id);
			if (!turn) return res.status(404).json({ error: '回合不存在' });
			res.json(turn);
		} catch (error) {
			next(error);
		}
	});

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
		if (
			body.clientTurnId !== undefined &&
			(typeof body.clientTurnId !== 'string' || !UUID_RE.test(body.clientTurnId))
		) {
			res.status(400).json({ error: 'clientTurnId 必须是 UUID' });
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
		let claimedRunId: string | undefined;
		const writeSseError = (err: unknown): void => {
			sseEvent(res, 'error', errorPayload(err));
			res.end();
		};

		try {
			if (typeof body.clientTurnId === 'string') {
				const claimed = await turnRepo().claim(
					userId,
					body.clientTurnId,
					turnRequestHash({
						message: body.message,
						...(typeof body.sessionId === 'string'
							? { sessionId: body.sessionId }
							: {}),
						...(typeof body.model === 'string' ? { model: body.model } : {}),
					}),
				);
				if (!claimed.fresh) {
					recordAiSignal('idempotency_hit');
					if (claimed.turn.status === 'completed' && claimed.turn.result) {
						const result = claimed.turn.result;
						if (flagOff('AGENT_STREAM')) return void res.json(result);
						res.status(200).setHeader(
							'Content-Type',
							'text/event-stream; charset=utf-8',
						);
						res.setHeader('Cache-Control', 'no-cache');
						res.flushHeaders();
						sseDelta(res, result.reply);
						sseEvent(res, 'done', {
							sessionId: result.sessionId,
							usage: result.usage,
							toolTrace: result.toolTrace,
						});
						return void res.end();
					}
					const code =
						claimed.turn.status === 'running'
							? 'TURN_IN_PROGRESS'
							: claimed.turn.status === 'outcome_unknown'
								? 'TURN_OUTCOME_UNKNOWN'
								: (claimed.turn.errorCode ?? 'TURN_FAILED');
					return void res.status(409).json({
						error: `回合状态：${claimed.turn.status}`,
						code,
						turn: claimed.turn,
					});
				}
				claimedRunId = claimed.runId;
			}
			const prepared = await service.prepare({
				userId,
				userName: requestUserName(req),
				message: body.message,
				...(typeof body.sessionId === 'string' ? { sessionId: body.sessionId } : {}),
				deferContext: !!claimedRunId && process.env.AI_CHAT_GRAPH === 'on',
			});
			if (claimedRunId)
				await turnRepo().attachSession(claimedRunId, userId, prepared.session.id);

			// C5：请求级超时预算 + 客户端断连信号，AbortSignal.any 合成后贯通整条链路（off/SSE 两路共用）
			const clientBudget = Number(req.get('X-Request-Budget-Ms'));
			const budget = AbortSignal.timeout(
				Number.isFinite(clientBudget) && clientBudget >= 1000
					? Math.min(REQUEST_BUDGET_MS, Math.floor(clientBudget))
					: REQUEST_BUDGET_MS,
			);
			const disconnect = new AbortController();
			res.on('close', () => disconnect.abort());
			const requestSignal = AbortSignal.any([budget, disconnect.signal]);

			const runDeps = {
				prepared,
				userId,
				...(claimedRunId ? { turn: { runId: claimedRunId, repo: turnRepo() } } : {}),
				...(typeof body.model === 'string' ? { model: body.model } : {}),
				signal: requestSignal,
			};

			// AGENT_STREAM=off 逃生门：整段 JSON
			if (flagOff('AGENT_STREAM')) {
				const result = await service.execute(runDeps);
				res.json({
					sessionId: prepared.session.id,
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
				const result = await service.execute({
					...runDeps,
					onEvent: (event) => sseEvent(res, 'tool', event),
					onDelta: (delta) => sseDelta(res, delta),
				});
				sseEvent(res, 'done', {
					sessionId: prepared.session.id,
					// C6 契约：done 帧 usage 内置 model = 末轮真实模型（deps.model ?? getDefaultTextModel）
					usage: { ...result.usageSum, model: result.finalModel },
					toolTrace: result.toolTrace,
				});
			} finally {
				clearInterval(heartbeat);
			}
			res.end();
		} catch (err) {
			if (claimedRunId) {
				try {
					const code = (err as { code?: string })?.code ?? 'TURN_FAILED';
					if (code === 'TURN_OUTCOME_UNKNOWN') await turnRepo().markUnknown(claimedRunId);
					else await turnRepo().fail(claimedRunId, code);
				} catch (recordError) {
					console.error('[chat/turn] fail record:', recordError);
				}
			}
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
		// 无云库连接串或本地 JSON 模式：静默降级（主动关怀是被动增益，绝不弹 503）
		if (!getDatabaseUrl()) return silent();
		const userId = requestUserId(req);
		if (careInFlight.has(userId)) {
			try {
				await careInFlight.get(userId);
			} catch {
				// 并发首请求完成后按 24h 节流静默返回
			}
			return silent();
		}
		const runCare = (async () => {
			let careModel = getAgentLoopModel();
			let reservationId: string | undefined;
			let usedSharedKey = false;
			let started = Date.now();
			try {
				// 单次 DB 查询：读 last_care_at（缓存判定）+ display_name/motto（关怀文案素材）
				const rows = (await withRetry(
					(sql) =>
						sql`SELECT last_care_at, display_name, motto FROM users WHERE id = ${userId}`,
				)) as Array<Record<string, unknown>>;
				if (rows.length === 0) return silent();
				const lastCareAt = rows[0].last_care_at as string | null;
				if (lastCareAt) {
					const elapsed = Date.now() - new Date(lastCareAt).getTime();
					if (Number.isFinite(elapsed) && elapsed < CARE_INTERVAL_MS) return silent();
				}

				const tasks = await repo.listTasks(userId);
				const today = todayBeijing();
				const stats: CareStats = { overdue: 0, today: 0, doneWeek: 0 };
				for (const t of tasks) {
					if (!t.completed && t.dueDate !== undefined) {
						if (t.dueDate < today) stats.overdue += 1;
						else if (t.dueDate === today) stats.today += 1;
					}
				}
				const weekStartDay = todayBeijing(Date.now() - 6 * 24 * 60 * 60 * 1000);
				stats.doneWeek = await repo.countRecentCompletions(userId, weekStartDay);

				const auth = await authorizeAiCall(repo, userId, 'care');
				reservationId = auth.reservationId;
				usedSharedKey = auth.usedSharedKey;
				started = Date.now();
				careModel = getAgentLoopModel();
				const careUserPrompt = buildCareUser(stats, {
					displayName: rows[0].display_name as string | null,
					motto: rows[0].motto as string | null,
				});
				const { content } = await chatPlain(
					auth.apiKey,
					[
						{ role: 'system', content: CARE_SYSTEM },
						{ role: 'user', content: careUserPrompt },
					],
					{ model: careModel },
				);
				const message = content.trim();
				const est = estimateAiCostFromTexts(`${CARE_SYSTEM}\n${careUserPrompt}`, content);
				await recordAiUsage({
					userId,
					feature: 'care',
					model: careModel,
					usedSharedKey,
					reservationId,
					tokensIn: est.tokensIn,
					tokensOut: est.tokensOut,
					latencyMs: Date.now() - started,
					status: message === '' ? 'degraded' : 'ok',
				});
				reservationId = undefined;
				if (message === '') return silent();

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
				if (reservationId) {
					await recordAiUsage({
						userId,
						feature: 'care',
						model: careModel,
						usedSharedKey,
						reservationId,
						latencyMs: Date.now() - started,
						status: 'failed',
						errorCode: (err as { code?: string })?.code,
					}).catch(() => undefined);
				}
				console.error('[chat/care] 主动关怀静默降级:', err);
				silent();
			}
		})();
		careInFlight.set(userId, runCare);
		try {
			await runCare;
		} finally {
			careInFlight.delete(userId);
		}
	});

	return router;
}
