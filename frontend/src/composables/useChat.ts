import { ref } from 'vue';

import {
	chatApi,
	type CarePayload,
	type ChatMessage,
	type ChatSession,
	type ChatToolTrace,
	type ChatUsage,
	type ChatJsonReply,
} from '@/api/client';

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
const loadingSessions = ref(false);
const loadingMessages = ref(false);
const error = ref('');
/** 主动关怀留言（四期阶段6）：模块级单例，抽屉反复开关仍可见；登出/切换账号由 clear() 清零 */
const care = ref<CarePayload | null>(null);

/* ---------------- 代际守卫（复刻 useAiDrafts 模式） ---------------- */

/**
 * 代际号：clear()（账号切换/登出）推进代际；
 * SSE 流中每次写回前检查 isCurrent(gen)，失效则丢弃，杜绝跨账号残留。
 */
let generation = 0;

function stamp(): number {
	return generation;
}

function isCurrent(gen: number): boolean {
	return gen === generation;
}

/** 账号切换/登出清零：推进代际使在途 SSE 返回后结果作废 */
function clear(): void {
	generation += 1;
	sessions.value = [];
	currentSessionId.value = null;
	messages.value = [];
	streaming.value = false;
	streamContent.value = '';
	toolEvents.value = [];
	usage.value = null;
	loadingSessions.value = false;
	loadingMessages.value = false;
	error.value = '';
	// 四期阶段6：登出/切换账号清零主动关怀，杜绝跨账号残留（与上方状态同款代际守卫）
	care.value = null;
}

/* ---------------- 会话管理 ---------------- */

async function fetchSessions(): Promise<void> {
	loadingSessions.value = true;
	error.value = '';
	try {
		sessions.value = await chatApi.listSessions();
	} catch (err) {
		error.value = err instanceof Error ? err.message : '会话列表拉取翻车';
		throw err;
	} finally {
		loadingSessions.value = false;
	}
}

async function selectSession(id: string): Promise<void> {
	currentSessionId.value = id;
	loadingMessages.value = true;
	error.value = '';
	messages.value = [];
	streamContent.value = '';
	toolEvents.value = [];
	try {
		const data = await chatApi.getSession(id);
		messages.value = data.messages;
	} catch (err) {
		error.value = err instanceof Error ? err.message : '消息加载翻车';
		throw err;
	} finally {
		loadingMessages.value = false;
	}
}

async function removeSession(id: string): Promise<void> {
	await chatApi.deleteSession(id);
	sessions.value = sessions.value.filter((s) => s.id !== id);
	if (currentSessionId.value === id) {
		currentSessionId.value = null;
		messages.value = [];
		streamContent.value = '';
		toolEvents.value = [];
	}
}

function newSession(): void {
	currentSessionId.value = null;
	messages.value = [];
	streamContent.value = '';
	toolEvents.value = [];
	usage.value = null;
	error.value = '';
}

/* ---------------- SSE 解析 ---------------- */

interface SSEFrame {
	event?: string;
	data: string;
}

/** 手工解析 SSE 文本块为帧数组 */
function parseSSEChunk(buffer: string): { frames: SSEFrame[]; remaining: string } {
	const frames: SSEFrame[] = [];
	// SSE 帧以双换行分隔
	const parts = buffer.split('\n\n');
	// 最后一段可能不完整，留到下次
	const remaining = parts.pop() ?? '';
	for (const part of parts) {
		if (!part.trim()) continue;
		// 注释心跳 `: ping` 跳过
		if (part.startsWith(':')) continue;
		let event: string | undefined;
		const dataLines: string[] = [];
		for (const line of part.split('\n')) {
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

/** 处理单个 SSE 帧 */
function handleFrame(frame: SSEFrame, gen: number): 'continue' | 'done' | 'error' {
	if (!isCurrent(gen)) return 'done'; // 代际失效，静默终止

	try {
		const payload = JSON.parse(frame.data);

		if (frame.event === 'tool') {
			// tool_start / tool_result 事件
			toolEvents.value = [
				...toolEvents.value,
				{ type: payload.type ?? 'tool_start', name: payload.name ?? '', brief: payload.brief ?? '' },
			];
			return 'continue';
		}

		if (frame.event === 'done') {
			// 终帧：sessionId + toolTrace + usage
			const sessionId = payload.sessionId as string;
			const toolTrace = (payload.toolTrace ?? []) as ChatToolTrace[];
			const u = payload.usage as ChatUsage | undefined;

			// 将流式内容落为正式消息
			if (streamContent.value) {
				messages.value = [
					...messages.value,
					{
						id: `local-${Date.now()}`,
						role: 'assistant',
						content: streamContent.value,
						toolCalls: toolTrace.length > 0 ? toolTrace : undefined,
						createdAt: new Date().toISOString(),
					},
				];
			}
			streamContent.value = '';
			toolEvents.value = [];
			currentSessionId.value = sessionId;
			if (u) usage.value = u;
			streaming.value = false;
			return 'done';
		}

		if (frame.event === 'error') {
			error.value = payload.error ?? '军师翻车了';
			streaming.value = false;
			streamContent.value = '';
			toolEvents.value = [];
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
 * 错误原样上抛（ApiError），由调用方分流 401/402/AI_KEY_INVALID。
 */
async function send(message: string, model?: string): Promise<void> {
	if (!message.trim()) return;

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

	try {
		const res = await chatApi.sendSSE({
			sessionId: currentSessionId.value ?? undefined,
			message,
			model,
		});

		if (!isCurrent(gen)) {
			streaming.value = false;
			return;
		}

		const ct = res.headers.get('content-type') ?? '';

		// JSON 模式（AGENT_STREAM=off）：直接解析完整响应
		if (ct.includes('application/json')) {
			const json = (await res.json()) as ChatJsonReply;
			if (!isCurrent(gen)) { streaming.value = false; return; }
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
			usage.value = json.usage;
			streaming.value = false;
			// 刷新会话列表
			void fetchSessions().catch(() => {});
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
				if (result === 'done' || result === 'error') {
					if (result === 'done') void fetchSessions().catch(() => {});
					return;
				}
			}
		}

		// 流正常结束但未收到 done 帧（断流）：以服务端消息为准重载
		if (isCurrent(gen) && streaming.value) {
			streaming.value = false;
			if (currentSessionId.value) {
				try {
					const data = await chatApi.getSession(currentSessionId.value);
					if (isCurrent(gen)) messages.value = data.messages;
				} catch { /* 重载失败静默 */ }
			}
			void fetchSessions().catch(() => {});
		}
	} catch (err) {
		if (!isCurrent(gen)) return;
		streaming.value = false;
		streamContent.value = '';
		toolEvents.value = [];
		throw err; // 上抛给调用方分流
	}
}

/* ---------------- 主动关怀（四期阶段6：懒触发） ---------------- */

/**
 * 拉取主动关怀留言：首屏任务列表就绪后由 App 异步调用（不 await、不阻塞）。
 * chatApi.getCare() 已把网络/非 200 异常吞成 null，本函数不再抛；
 * 接入既有代际守卫：请求返回时若已登出/切换账号（gen 失效），结果作废，防跨账号残留。
 */
async function loadCare(): Promise<void> {
	const gen = stamp();
	const result = await chatApi.getCare();
	if (!isCurrent(gen)) return;
	care.value = result;
}

/** 关闭/收起置顶关怀卡（仅本页面生命周期内隐藏，不落 localStorage） */
function dismissCare(): void {
	care.value = null;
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
		stamp,
		isCurrent,
	};
}