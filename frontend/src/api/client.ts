/**
 * Web 前端 API 客户端（薄包装层）。
 *
 * 核心 HTTP / SSE / 端点逻辑全部委托给平台无关的 @todo/api-core；本文件只负责三件事：
 *   1. 实现并注入基于浏览器 fetch 的 FetchAdapter（HttpAdapter 的 Web 实现）；
 *   2. re-export api-core 的类型与端点，保持外部 `@/api/client` 的导入面逐字不变；
 *   3. 保留 Web 端特有、api-core 未覆盖的入口——
 *      chatApi.sendSSE（返回原始 Response，供 useChat 手工读 ReadableStream）
 *      aiApi.transcribe（支持外部 AbortSignal；api-core 的 RequestOptions 无 signal 字段）。
 *
 * 设计原则：对外 API 签名与重构前逐字一致，所有 composable/component 零改动。
 */
import {
	// 值：错误类型 / 配置入口 / SSE 解析 / 平台无关端点
	ApiError,
	isUnauthorizedError,
	configureApiClient,
	parseSSEChunk,
	taskApi,
	tagApi,
	authApi,
	profileApi,
	kbApi,
	aiApi as coreAiApi,
	chatApi as coreChatApi,
	// 类型：适配器契约 + Web 特有入口所需
	type HttpAdapter,
	type RequestOptions,
	type StreamHandle,
	type UploadResult,
	type SSEFrame,
	type AiTranscribeResult,
	type ChatSendInput,
} from '@todo/api-core';

/* ---------------- 核心 fetch 逻辑（等价于原 request<T>） ---------------- */

/**
 * C-2：为端点统一注入 15s 超时，防止 Vercel maxDuration=300 外溢导致用户面对超长 spinner。
 * 传入外部 signal 时用 AbortSignal.any 合并（任一触发即 abort）——
 * 兼容 Chrome 116+ / Firefox 124+ / Safari 17.4+（本项目目标浏览器均覆盖）。
 * chatApi（SSE 长连接）不走此超时。
 */
function withTimeout(outerSignal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(15_000);
	if (!outerSignal) return timeout;
	return AbortSignal.any([outerSignal, timeout]);
}

/** 把错误响应体归一为 ApiError：优先透传后端 { error, code }，缺失则回落默认文案 */
function toApiError(data: unknown, status: number): ApiError {
	const message =
		data !== null &&
		typeof data === 'object' &&
		typeof (data as { error?: unknown }).error === 'string'
			? ((data as { error: string }).error as string)
			: `请求翻车了（${status}）`;
	// 业务码（AI_KEY_REQUIRED / AI_KEY_INVALID 等）从响应体透传，供上层分流处理
	const rawCode =
		data !== null && typeof data === 'object' ? (data as { code?: unknown }).code : undefined;
	return new ApiError(message, status, typeof rawCode === 'string' ? rawCode : undefined);
}

/**
 * 统一的 fetch → JSON 解析 → 错误映射逻辑（与原 client.ts request<T> 逐字一致）：
 * - 凭证是 httpOnly cookie：前端不存任何 token，靠浏览器自动携带；显式 credentials:'include' 保证各场景都带上；
 * - 204 无响应体，直接返回 undefined（绝不触碰 json()）；
 * - 成功响应必须是合法 JSON，解析失败说明后端异常，抛出而不是吞成 null；
 * - 非 2xx：从响应体透传 error 文案与业务 code，映射为 ApiError。
 */
async function coreRequest<T>(url: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
	const res = await fetch(url, { ...init, credentials: 'include', signal });

	// 204 无响应体，直接返回
	if (res.status === 204) {
		return undefined as T;
	}

	let data: unknown;
	try {
		data = await res.json();
	} catch {
		if (res.ok) {
			// 成功响应必须是合法 JSON：解析失败说明后端异常，抛出而不是吞成 null
			throw new ApiError('响应不是合法 JSON', res.status);
		}
		// 错误响应解析失败时置 null，交给下方统一错误文案处理
		data = null;
	}

	if (!res.ok) {
		throw toApiError(data, res.status);
	}

	return data as T;
}

/* ---------------- FetchAdapter：HttpAdapter 的浏览器 fetch 实现 ---------------- */

class FetchAdapter implements HttpAdapter {
	/** 普通 JSON 请求：把 api-core 的 RequestOptions 映射为 fetch init，注入默认 15s 超时 */
	async request<T>(path: string, options?: RequestOptions): Promise<T> {
		const hasBody = options?.body !== undefined;
		const init: RequestInit = {
			method: options?.method ?? 'GET',
			headers: {
				// 有 body 才声明 JSON 内容类型（与原 request<T> 一致：GET/DELETE 不带）
				...(hasBody ? { 'Content-Type': 'application/json' } : {}),
				...(options?.headers ?? {}),
			},
			body: hasBody ? JSON.stringify(options?.body) : undefined,
		};
		return coreRequest<T>(path, init, AbortSignal.timeout(options?.timeout ?? 15_000));
	}

	/**
	 * SSE 流式请求：fetch + ReadableStream 逐块解析，用 api-core 的 parseSSEChunk 拆帧后回调 onFrame。
	 * 返回 StreamHandle，abort() 中止在途流；流开启前错误 / 传输错误统一走 onError。
	 */
	stream(
		path: string,
		body: unknown,
		onFrame: (frame: SSEFrame) => void,
		onError?: (err: Error) => void,
	): StreamHandle {
		const controller = new AbortController();
		void (async () => {
			try {
				const res = await fetch(path, {
					method: 'POST',
					credentials: 'include',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(body),
					signal: controller.signal,
				});
				// 流开启前的错误：!ok → 按普通 JSON 错误归一后回调 onError
				if (!res.ok) {
					let data: unknown = null;
					try {
						data = await res.json();
					} catch {
						/* 解析失败置 null，交 toApiError 回落默认文案 */
					}
					onError?.(toApiError(data, res.status));
					return;
				}
				const reader = res.body?.getReader();
				if (!reader) {
					onError?.(new Error('流式响应无 body'));
					return;
				}
				const decoder = new TextDecoder();
				let buffer = '';
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					buffer += decoder.decode(value, { stream: true });
					const parsed = parseSSEChunk(buffer);
					buffer = parsed.remaining;
					for (const frame of parsed.frames) onFrame(frame);
				}
			} catch (err) {
				// 主动 abort（controller.abort）静默收敛，其余传输错误回调 onError
				if (err instanceof DOMException && err.name === 'AbortError') return;
				onError?.(err instanceof Error ? err : new Error(String(err)));
			}
		})();
		return {
			abort() {
				controller.abort();
			},
		};
	}

	/** Web 端文件上传走 base64 JSON body，不使用文件路径上传；实现接口但明确拒绝 */
	async upload(
		_path: string,
		_filePath: string,
		_name: string,
		_formData?: Record<string, string>,
	): Promise<UploadResult> {
		throw new Error('Web adapter does not support file-path upload; use base64 JSON endpoints');
	}
}

/** 应用启动即注入 FetchAdapter；baseUrl 为空 = 同源相对路径（/api/...） */
configureApiClient(new FetchAdapter(), '');

/* ---------------- Web 特有端点增强 ---------------- */

/**
 * Web 端 aiApi：在 api-core 基础上补回 transcribe 的外部 signal 支持。
 * api-core 的 RequestOptions 无 signal 字段，故 transcribe 直接走 coreRequest + withTimeout(signal)，
 * 语义与原 client.ts 逐字一致（15s 超时与外部 abort 任一触发即中止）。
 */
export const aiApi = {
	...coreAiApi,
	transcribe(
		input: { audio: string; model?: string },
		signal?: AbortSignal,
	): Promise<AiTranscribeResult> {
		return coreRequest<AiTranscribeResult>(
			'/api/ai/transcribe',
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(input),
			},
			withTimeout(signal),
		);
	},
};

/**
 * Web 端 chatApi：在 api-core 基础上补回 sendSSE。
 * sendSSE 返回原始 Response（而非 adapter.stream 的回调式），因为 useChat.ts 需手工读
 * ReadableStream 并区分 JSON 模式（application/json）与 SSE 模式——这是 Web 端独有的消费方式。
 * 流开启前的错误按普通 JSON 错误抛 ApiError；流开启后原样返回 Response 供调用方读流。
 */
export const chatApi = {
	...coreChatApi,
	async sendSSE(input: ChatSendInput, signal?: AbortSignal): Promise<Response> {
		const res = await fetch('/api/chat/send', {
			method: 'POST',
			credentials: 'include',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(input),
			signal,
		});
		// 流开启前的错误：!ok → 按普通 JSON 错误处理
		if (!res.ok) {
			let data: unknown = null;
			try {
				data = await res.json();
			} catch {
				/* 解析失败置 null */
			}
			throw toApiError(data, res.status);
		}
		return res;
	},
};

/* ---------------- re-export：保持外部导入面逐字不变 ---------------- */

// 错误类型 + 平台无关端点（未经 Web 增强的直接透传）
export { ApiError, isUnauthorizedError, taskApi, tagApi, authApi, profileApi, kbApi };

// 类型 re-export（与原 client.ts 导出的公共类型一一对应）
export type {
	TaskQuery,
	AiModelCatalog,
	AiParseResult,
	AiRankEntry,
	AiRankResult,
	AiTranscribeResult,
	KbBatchResult,
	ChatSession,
	ChatMessage,
	ChatToolTrace,
	ChatUsage,
	ChatSendInput,
	ChatJsonReply,
	PlanStatus,
	PlanItem,
	ApprovedPlanItem,
	PlanView,
	PlanDecisionItem,
	CareStats,
	CarePayload,
	CareResponse,
	SessionUsage,
	ChatSessionDetail,
	UserMemory,
	FeedbackCategory,
	AiUsageSummary,
	BlockerReasonCode,
	TaskExecutionLog,
	TodayFocusResult,
	PlanDiagnosis,
	WeeklyReviewResult,
	AgentSkillSummary,
} from '@todo/api-core';
