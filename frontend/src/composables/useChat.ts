import { accumulateUsage, newClientTurnId } from '@todo/api-core';
import { ref } from 'vue';

import {
	chatApi,
	type CarePayload,
	type ChatMessage,
	type ChatSession,
	type ChatToolTrace,
	type ChatUsage,
	type ChatJsonReply,
	type SessionUsage,
	type UserMemory,
} from '@/api/client';
import { createGeneration } from '@/composables/generation';

/**
 * 陪伴面板数据源（模块级单例，与 useAiDrafts 同款）：
 * 面板反复开合时会话/消息不丢，流式渲染状态跨组件共享。
 */

/* ---------------- 状态 ---------------- */

const sessions = ref<ChatSession[]>([]);
const currentSessionId = ref<string | null>(null);
const messages = ref<ChatMessage[]>([]);
const streaming = ref(false);
/** 流式增量拼接的文本（assistant 逐字渲染用） */
const streamContent = ref('');
/** 当前流式过程中的 tool 事件 */
const toolEvents = ref<Array<{ type: string; name: string; brief: string }>>([]);
/** 最近一次对话的 usage */
const usage = ref<ChatUsage | null>(null);
/**
 * 四期阶段7：当前会话累计 token（费用可视化的唯一数据源）。
 * 切换会话 ← 后端 GET /sessions/:id 的加性 usage 字段（SQL SUM）；
 * 本轮结束 ← SSE done 帧 / JSON 模式的 usage 增量累加；
 * 新对话、删当前会话、登出、切换账号一律清零（接入既有代际守卫，绝不跨账号残留）。
 */
const sessionUsage = ref<SessionUsage | null>(null);
const loadingSessions = ref(false);
const loadingMessages = ref(false);
const error = ref('');
/** 主动关怀留言（四期阶段6）：模块级单例，抽屉反复开关仍可见；登出/切换账号由 clear() 清零 */
const care = ref<CarePayload | null>(null);

/* ---------------- 代际守卫（修复轮 C8：抽共享 generation.ts，语义与原本地实现逐字一致） ---------------- */

/**
 * 代际号：clear()（账号切换/登出）推进代际；
 * SSE 流中每次写回前检查 isCurrent(gen)，失效则丢弃，杜绝跨账号残留。
 */
const { stamp, isCurrent, bump } = createGeneration();

/** 在途 SSE 请求的取消句柄：clear()（账号切换/登出）时 abort，立刻止损不再读流 */
let streamAbort: AbortController | null = null;
let pendingTurn: { id: string; message: string; model?: string; sessionId: string | null } | null =
	null;

/** 账号切换/登出清零：中止在途请求 + 推进代际使晚到结果作废 */
function clear(): void {
	pendingTurn = null;
	streamAbort?.abort();
	streamAbort = null;
	bump();
	sessions.value = [];
	currentSessionId.value = null;
	messages.value = [];
	streaming.value = false;
	streamContent.value = '';
	toolEvents.value = [];
	usage.value = null;
	sessionUsage.value = null;
	loadingSessions.value = false;
	loadingMessages.value = false;
	error.value = '';
	// 四期阶段6：登出/切换账号清零主动关怀，杜绝跨账号残留（与上方状态同款代际守卫）
	care.value = null;
	careFetched = false;
	// C10-2：登出/切号清零记忆，杜绝跨账号残留
	memories.value = [];
	clearEpoch += 1;
	sessionsFetchSeq += 1;
	selectSessionSeq += 1;
}

let clearEpoch = 0;
let sessionsFetchSeq = 0;
let selectSessionSeq = 0;

/* ---------------- 会话管理 ---------------- */

async function fetchSessions(opts: { preserveError?: boolean } = {}): Promise<void> {
	const epoch = clearEpoch;
	const seq = ++sessionsFetchSeq;
	loadingSessions.value = true;
	if (!opts.preserveError) error.value = '';
	try {
		const list = await chatApi.listSessions();
		if (epoch !== clearEpoch || seq !== sessionsFetchSeq) return;
		sessions.value = list;
	} catch (err) {
		if (epoch !== clearEpoch || seq !== sessionsFetchSeq) return;
		if (!opts.preserveError) {
			error.value = err instanceof Error ? err.message : '会话列表拉取翻车';
		}
		throw err;
	} finally {
		if (epoch === clearEpoch && seq === sessionsFetchSeq) {
			loadingSessions.value = false;
		}
	}
}

async function selectSession(id: string): Promise<void> {
	const epoch = clearEpoch;
	const seq = ++selectSessionSeq;
	currentSessionId.value = id;
	loadingMessages.value = true;
	error.value = '';
	messages.value = [];
	streamContent.value = '';
	toolEvents.value = [];
	sessionUsage.value = null;
	try {
		const data = await chatApi.getSession(id);
		if (epoch !== clearEpoch || seq !== selectSessionSeq) return;
		messages.value = data.messages;
		// 四期阶段7：切换会话直接吃后端聚合好的累计 token（加性字段，缺失按 0 计）
		sessionUsage.value = {
			...data.usage,
			tokensIn: data.usage?.tokensIn ?? 0,
			tokensOut: data.usage?.tokensOut ?? 0,
		};
		// 上一会话「最近一轮」的 usage 不属于本会话，清零避免 token/费用串台
		usage.value = null;
	} catch (err) {
		if (epoch !== clearEpoch || seq !== selectSessionSeq) return;
		error.value = err instanceof Error ? err.message : '消息加载翻车';
		throw err;
	} finally {
		if (epoch === clearEpoch && seq === selectSessionSeq) {
			loadingMessages.value = false;
		}
	}
}

async function removeSession(id: string): Promise<void> {
	const epoch = clearEpoch;
	await chatApi.deleteSession(id);
	if (epoch !== clearEpoch) return;
	sessions.value = sessions.value.filter((s) => s.id !== id);
	if (currentSessionId.value === id) {
		currentSessionId.value = null;
		messages.value = [];
		streamContent.value = '';
		toolEvents.value = [];
		// 四期阶段7：会话都没了，累计费用自然归零
		usage.value = null;
		sessionUsage.value = null;
	}
}

function newSession(): void {
	currentSessionId.value = null;
	messages.value = [];
	streamContent.value = '';
	toolEvents.value = [];
	usage.value = null;
	// 四期阶段7：新对话从零起账
	sessionUsage.value = null;
	error.value = '';
}

/* ---------------- SSE 解析 ---------------- */

interface SSEFrame {
	event?: string;
	data: string;
}

/**
 * SSE error 帧的结构化错误（修复轮 C9 / M5）：
 * 完整保留后端 errorPayload 的 code（AI_KEY_REQUIRED / AI_KEY_INVALID 等），
 * 由 send() 上抛，ChatPanel 的 classifyAiError 统一分流——与流开启前的 HTTP ApiError 同一套路由，
 * 杜绝"SSE 错误只会显示文案、不弹钥匙引导"的第二套分流。
 * status 固定 0：流已以 200 开启，帧内不带 HTTP 状态，且绝不误触 401 登录失效路径。
 */
export class ChatStreamError extends Error {
	readonly status = 0;
	readonly code?: string;

	constructor(message: string, code?: string) {
		super(message);
		this.name = 'ChatStreamError';
		this.code = code;
	}
}

/**
 * done 帧最终内容为空时的前端兜底（修复轮 C9 / M3-frontend）：
 * 后端 loop.ts 已有同款 EMPTY_REPLY_FALLBACK，这里是流式路径的最后一道保险
 * （如降级/旧部署没兜住时不再渲染空气泡），文案与后端逐字一致。
 */
const EMPTY_REPLY_FALLBACK = '军师一时语塞，没憋出话来——主人再给点线索？';

/** 手工解析 SSE 文本块为帧数组 */
function parseSSEChunk(buffer: string): { frames: SSEFrame[]; remaining: string } {
	const frames: SSEFrame[] = [];
	// SSE 帧以双换行分隔；修复轮 C9：兼容 CRLF 风格帧界（\r\n\r\n），代理/网关改写换行不再粘帧
	const parts = buffer.split(/\r?\n\r?\n/);
	// 最后一段可能不完整，留到下次
	const remaining = parts.pop() ?? '';
	for (const part of parts) {
		if (!part.trim()) continue;
		// 注释心跳 `: ping` 跳过
		if (part.startsWith(':')) continue;
		let event: string | undefined;
		const dataLines: string[] = [];
		for (const rawLine of part.split(/\r?\n/)) {
			// 修复轮 C9：再剥一层残留的尾部 \r（帧界正则未覆盖的孤行场景）
			const line = rawLine.replace(/\r$/, '');
			if (line.startsWith('event:')) {
				event = line.slice(6).trim();
			} else if (line.startsWith('data:')) {
				dataLines.push(line.slice(5).trimStart());
			}
			// 其余行（id: / retry: / 注释）忽略
		}
		if (dataLines.length > 0) {
			frames.push({ event, data: dataLines.join('\n') });
		}
	}
	return { frames, remaining };
}

/** error 帧的结构化错误暂存：handleFrame 置入，send() 的帧循环取出统一抛出（每次 send 前复位） */
let lastFrameError: ChatStreamError | null = null;

/** 处理单个 SSE 帧 */
function handleFrame(frame: SSEFrame, gen: number): 'continue' | 'done' | 'error' {
	if (!isCurrent(gen)) return 'done'; // 代际失效，静默终止

	try {
		const payload = JSON.parse(frame.data);

		if (frame.event === 'tool') {
			// tool_start / tool_result 事件
			toolEvents.value = [
				...toolEvents.value,
				{
					type: payload.type ?? 'tool_start',
					name: payload.name ?? '',
					brief: payload.brief ?? '',
				},
			];
			return 'continue';
		}

		if (frame.event === 'done') {
			// 终帧：sessionId + toolTrace + usage
			const sessionId = payload.sessionId as string;
			const toolTrace = (payload.toolTrace ?? []) as ChatToolTrace[];
			const u = payload.usage as ChatUsage | undefined;

			// 将流式内容落为正式消息；修复轮 C9（M3-frontend）：最终内容为空则用兜底文案，绝不渲染空气泡
			const finalContent = streamContent.value.trim()
				? streamContent.value
				: EMPTY_REPLY_FALLBACK;
			messages.value = [
				...messages.value,
				{
					id: `local-${Date.now()}`,
					role: 'assistant',
					content: finalContent,
					toolCalls: toolTrace.length > 0 ? toolTrace : undefined,
					createdAt: new Date().toISOString(),
				},
			];
			streamContent.value = '';
			toolEvents.value = [];
			currentSessionId.value = sessionId;
			if (u) {
				usage.value = u;
				// 四期阶段7：本轮 usage 增量累加到会话累计（与后端 SUM 同口径：只算 assistant 轮）
				// 保留每轮的模型明细，不把历史用量归到本轮模型。
				sessionUsage.value = accumulateUsage(sessionUsage.value, u);
			}
			streaming.value = false;
			return 'done';
		}

		if (frame.event === 'error') {
			// 修复轮 C9（M5）：保留后端 code，交由 send() 抛结构化 ChatStreamError、面板 classifyAiError 统一分流
			const message =
				typeof payload.error === 'string' && payload.error !== ''
					? payload.error
					: '军师翻车了';
			const code = typeof payload.code === 'string' ? payload.code : undefined;
			// 修复轮 C9（M4 输入/内容保全）：已流出的文字固化为一条 assistant 消息而非清空——
			// 出错时后端尚未落库，刷新后这条会消失，文案里明确提示
			if (streamContent.value.trim()) {
				messages.value = [
					...messages.value,
					{
						id: `local-${Date.now()}`,
						role: 'assistant',
						content: `${streamContent.value}\n\n（这条可能没存上，刷新后会消失）`,
						createdAt: new Date().toISOString(),
					},
				];
			}
			error.value = message;
			streaming.value = false;
			streamContent.value = '';
			toolEvents.value = [];
			lastFrameError =
				code === undefined
					? new ChatStreamError(message)
					: new ChatStreamError(message, code);
			return 'error';
		}

		// 无 event 名 → delta 增量文本
		if (!frame.event && payload.delta) {
			streamContent.value += payload.delta as string;
			return 'continue';
		}
	} catch {
		// JSON 解析失败：跳过该帧
	}
	return 'continue';
}

/* ---------------- 发送消息 ---------------- */

/**
 * 发送消息：走 SSE 流式解析。
 * 错误一律上抛（流开启前 = ApiError；流中 error 帧 = 结构化 ChatStreamError，保留 payload.code），
 * 由调用方（ChatPanel classifyAiError）统一分流 401/402/AI_KEY_REQUIRED/AI_KEY_INVALID；
 * 修复轮 C9：抛错即失败——调用方据此保全输入框文本，成功 resolve 才清空。
 */
async function send(message: string, model?: string): Promise<void> {
	if (!message.trim() || streaming.value) return;
	const sessionIdAtSubmit = currentSessionId.value;
	const clientTurnId =
		pendingTurn?.message === message &&
		pendingTurn.model === model &&
		pendingTurn.sessionId === sessionIdAtSubmit
			? pendingTurn.id
			: newClientTurnId();
	pendingTurn = { id: clientTurnId, message, model, sessionId: sessionIdAtSubmit };

	const gen = stamp();
	error.value = '';
	streaming.value = true;
	streamContent.value = '';
	toolEvents.value = [];
	usage.value = null;

	// 乐观插入用户消息
	messages.value = [
		...messages.value,
		{
			id: `local-user-${Date.now()}`,
			role: 'user',
			content: message,
			createdAt: new Date().toISOString(),
		},
	];

	// 每次发送新建独立 controller（旧流已被 :disabled 与 clear 语义排除，不会误伤合法请求）
	const controller = new AbortController();
	streamAbort = controller;

	try {
		const res = await chatApi.sendSSE(
			{
				sessionId: currentSessionId.value ?? undefined,
				message,
				model,
				clientTurnId,
			},
			controller.signal,
		);

		if (!isCurrent(gen)) {
			streaming.value = false;
			return;
		}

		const ct = res.headers.get('content-type') ?? '';

		// JSON 模式（AGENT_STREAM=off）：直接解析完整响应
		if (ct.includes('application/json')) {
			const json = (await res.json()) as ChatJsonReply;
			if (!isCurrent(gen)) {
				streaming.value = false;
				return;
			}
			messages.value = [
				...messages.value,
				{
					id: `local-${Date.now()}`,
					role: 'assistant',
					content: json.reply,
					toolCalls: json.toolTrace?.length ? json.toolTrace : undefined,
					createdAt: new Date().toISOString(),
				},
			];
			currentSessionId.value = json.sessionId;
			if (json.usage) {
				usage.value = json.usage;
				// 四期阶段7：JSON 模式（AGENT_STREAM=off）同样累加会话累计
				// JSON 模式使用相同的分模型累计口径。
				sessionUsage.value = accumulateUsage(sessionUsage.value, json.usage);
			}
			streaming.value = false;
			pendingTurn = null;
			// 刷新会话列表
			void fetchSessions({ preserveError: true }).catch(() => {});
			return;
		}

		// SSE 模式：手工读 ReadableStream
		const reader = res.body?.getReader();
		if (!reader) {
			error.value = '流式响应无 body';
			streaming.value = false;
			return;
		}

		const decoder = new TextDecoder();
		let buffer = '';
		lastFrameError = null;

		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!isCurrent(gen)) {
				reader.cancel().catch(() => {});
				streaming.value = false;
				return;
			}

			buffer += decoder.decode(value, { stream: true });
			const { frames, remaining } = parseSSEChunk(buffer);
			buffer = remaining;

			for (const frame of frames) {
				const result = handleFrame(frame, gen);
				if (result === 'done') {
					pendingTurn = null;
					void fetchSessions({ preserveError: true }).catch(() => {});
					return;
				}
				if (result === 'error') {
					// 修复轮 C9（M5）：error 帧不再静默 return——抛结构化错误（带 code），
					// 与流前 HTTP 错误共用面板 classifyAiError 分流；已流出文字已在 handleFrame 内固化
					void fetchSessions({ preserveError: true }).catch(() => {});
					throw lastFrameError ?? new ChatStreamError(error.value || '军师翻车了');
				}
			}
		}

		// 流正常结束但未收到 done 帧（断流）：以服务端消息为准重载
		if (isCurrent(gen) && streaming.value) {
			streaming.value = false;
			try {
				const turn = await chatApi.getTurn(clientTurnId);
				if (isCurrent(gen) && turn.status === 'completed' && turn.result) {
					pendingTurn = null;
					await selectSession(turn.result.sessionId);
					void fetchSessions({ preserveError: true }).catch(() => {});
					return;
				}
				if (isCurrent(gen) && turn.status === 'failed') pendingTurn = null;
				if (isCurrent(gen) && turn.status === 'outcome_unknown')
					error.value = '回合结果暂时无法核实，请勿重复发送相同操作';
			} catch (lookupErr) {
				if ((lookupErr as { status?: number })?.status === 404) {
					pendingTurn = null;
				}
			}
			if (currentSessionId.value) {
				try {
					const data = await chatApi.getSession(currentSessionId.value);
					if (isCurrent(gen)) {
						messages.value = data.messages;
						// 四期阶段7：断流重载时以后端 SUM 为准校正累计 token
						sessionUsage.value = {
							...data.usage,
							tokensIn: data.usage?.tokensIn ?? 0,
							tokensOut: data.usage?.tokensOut ?? 0,
						};
					}
				} catch {
					/* 重载失败静默 */
				}
			}
			void fetchSessions({ preserveError: true }).catch(() => {});
		}
	} catch (err) {
		if (!isCurrent(gen)) return;
		streamAbort = null;
		streaming.value = false;
		try {
			const turn = await chatApi.getTurn(clientTurnId);
			if (isCurrent(gen) && turn.status === 'completed' && turn.result) {
				pendingTurn = null;
				await selectSession(turn.result.sessionId);
				void fetchSessions({ preserveError: true }).catch(() => {});
				return;
			}
			if (turn.status === 'outcome_unknown')
				error.value = '回合结果无法核实，请检查任务和记忆后再操作';
			if (turn.status === 'failed') pendingTurn = null;
		} catch (lookupErr) {
			if ((lookupErr as { status?: number })?.status === 404) {
				pendingTurn = null;
			}
		}
		if (err instanceof ChatStreamError) {
			// error 帧：handleFrame 已固化 streamContent 并写好 error.value，直接上抛给面板分流
			toolEvents.value = [];
			throw err;
		}
		if (err instanceof DOMException && err.name === 'AbortError') {
			// 主动中止（clear() 登出/切号）：代际已失效则上方早退；走到这里说明是本页主动取消，静默收敛
			streamContent.value = '';
			toolEvents.value = [];
			return;
		}
		// 传输层错误（断网/上游断流）：修复轮 C9（M4）已流出的文字同样固化保全，再上抛分流
		if (streamContent.value.trim()) {
			messages.value = [
				...messages.value,
				{
					id: `local-${Date.now()}`,
					role: 'assistant',
					content: `${streamContent.value}\n\n（这条可能没存上，刷新后会消失）`,
					createdAt: new Date().toISOString(),
				},
			];
		}
		streamContent.value = '';
		toolEvents.value = [];
		throw err; // 上抛给调用方分流
	}
}

/* ---------------- 主动关怀（四期阶段6：懒触发） ---------------- */

/** M-5 防重复标记：模块级，clear() 时复位；保证面板反复开合只拉一次 */
let careFetched = false;

/**
 * 拉取主动关怀留言：ChatPanel 首次挂载时懒触发（不 await、不阻塞）。
 * chatApi.getCare() 已把网络/非 200 异常吞成 null，本函数不再抛；
 * 接入既有代际守卫：请求返回时若已登出/切换账号（gen 失效），结果作废，防跨账号残留。
 */
async function loadCare(): Promise<void> {
	if (careFetched) return;
	careFetched = true;
	const gen = stamp();
	const result = await chatApi.getCare();
	if (!isCurrent(gen)) return;
	care.value = result;
}

/** 关闭/收起置顶关怀卡（仅本页面生命周期内隐藏，不落 localStorage） */
function dismissCare(): void {
	care.value = null;
}

/* ---------------- C10-2：记忆管理（纳入代际守卫） ---------------- */

const memories = ref<UserMemory[]>([]);
const loadingMemories = ref(false);

/**
 * 拉取记忆列表：接入代际守卫，await 前 stamp、写回前 isCurrent。
 * 失败静默（记忆是被动增益，绝不弹错打扰用户）。
 */
async function fetchMemories(): Promise<void> {
	const gen = stamp();
	loadingMemories.value = true;
	try {
		const list = await chatApi.listMemories();
		if (!isCurrent(gen)) return;
		memories.value = list;
	} catch {
		// 静默降级：记忆拉取失败不影响主流程
	} finally {
		if (isCurrent(gen)) loadingMemories.value = false;
	}
}

/**
 * 删除一条记忆：成功后从本地列表移除，失败上抛由面板 fail() 分流。
 * 纳入代际守卫。
 */
async function removeMemory(id: string): Promise<void> {
	const gen = stamp();
	await chatApi.deleteMemory(id);
	if (!isCurrent(gen)) return;
	memories.value = memories.value.filter((m) => m.id !== id);
}

/* ---------------- 导出 ---------------- */

export function useChat() {
	return {
		sessions,
		currentSessionId,
		messages,
		streaming,
		streamContent,
		toolEvents,
		usage,
		sessionUsage,
		loadingSessions,
		loadingMessages,
		error,
		fetchSessions,
		selectSession,
		removeSession,
		newSession,
		send,
		clear,
		care,
		loadCare,
		dismissCare,
		memories,
		loadingMemories,
		fetchMemories,
		removeMemory,
		stamp,
		isCurrent,
	};
}
