/**
 * DashScope（OpenAI 兼容模式）原生 fetch 客户端，零新依赖。
 * 模块加载零副作用：所有配置惰性读取环境变量，Key 缺失在请求期才抛错。
 * 二期阶段 1：去共享密钥——apiKey 由调用方（用户自带钥匙）显式传入。
 */

/** 与 app.ts 的 ApiError 同构：被统一错误中间件收敛为 { error, code? } */
export interface AiError extends Error {
	status?: number;
	/** 机器可读错误码：AI_KEY_INVALID（用户钥匙被上游拒绝）等 */
	code?: string;
}

export interface ChatMessage {
	role: 'system' | 'user' | 'assistant';
	content: unknown;
}

export interface ChatOptions {
	model?: string;
	timeoutMs?: number;
}

export interface ModelCatalog {
	text: { options: string[]; default: string };
	vision: { options: string[]; default: string };
}

const DEFAULT_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const DEFAULT_TEXT_MODELS = ['qwen-flash', 'qwen-turbo', 'qwen-plus', 'qwen-max'];
const DEFAULT_VISION_MODELS = ['qwen-vl-plus', 'qwen-vl-max'];
const DEFAULT_TEXT_MODEL = 'qwen-plus';
const DEFAULT_VISION_MODEL = 'qwen-vl-plus';

/** 军师人设：固定 system 消息，保证输出契约稳定 */
export const SYSTEM_PROMPT = '你是「牛马军师」，只输出合法 JSON，绝不输出多余文字。';

/** 文本调用 20 秒 / 视觉调用 25 秒（函数时长上限 300 秒，预算充裕） */
export const TEXT_TIMEOUT_MS = 20_000;
export const VISION_TIMEOUT_MS = 25_000;

/** 429/5xx 重试 1 次前的退避时间 */
const RETRY_BACKOFF_MS = 1_000;

function envList(name: string, fallback: string[]): string[] {
	const raw = process.env[name];
	if (!raw) return [...fallback];
	const list = raw
		.split(',')
		.map((s) => s.trim())
		.filter((s) => s !== '');
	return list.length > 0 ? list : [...fallback];
}

export function getTextModelOptions(): string[] {
	return envList('AI_TEXT_MODELS', DEFAULT_TEXT_MODELS);
}

export function getVisionModelOptions(): string[] {
	return envList('AI_VISION_MODELS', DEFAULT_VISION_MODELS);
}

export function getDefaultTextModel(): string {
	const configured = process.env.AI_TEXT_MODEL;
	if (configured && getTextModelOptions().includes(configured)) return configured;
	const options = getTextModelOptions();
	return options.includes(DEFAULT_TEXT_MODEL) ? DEFAULT_TEXT_MODEL : options[0];
}

export function getDefaultVisionModel(): string {
	const configured = process.env.AI_VISION_MODEL;
	if (configured && getVisionModelOptions().includes(configured)) return configured;
	const options = getVisionModelOptions();
	return options.includes(DEFAULT_VISION_MODEL) ? DEFAULT_VISION_MODEL : options[0];
}

/** GET /api/ai/models 的数据源：白名单 + 默认档 */
export function listModels(): ModelCatalog {
	return {
		text: { options: getTextModelOptions(), default: getDefaultTextModel() },
		vision: { options: getVisionModelOptions(), default: getDefaultVisionModel() },
	};
}

/** 上游 401/403：钥匙被拒——400 + code:'AI_KEY_INVALID'（引导用户去设置中心换钥匙） */
function invalidKeyError(detail: string): AiError {
	const err: AiError = new Error(`这把钥匙开不了门（上游拒绝鉴权）：${detail.slice(0, 200)}`);
	err.status = 400;
	err.code = 'AI_KEY_INVALID';
	return err;
}

function upstreamError(status: number, detail: string): AiError {
	const err: AiError = new Error(`军师出师不利（上游 ${status}）：${detail.slice(0, 200)}`);
	err.status = 502;
	return err;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 提取 OpenAI 兼容响应里的首条正文 */
function extractContent(data: unknown): string {
	const choices = (data as { choices?: Array<{ message?: { content?: unknown } }> })?.choices;
	const content = choices?.[0]?.message?.content;
	return typeof content === 'string' ? content : '';
}

/**
 * 单次非流式 chat 调用：AbortSignal.timeout + 429/5xx 重试 1 次（退避 1s）。
 * jsonMode 时附带 response_format: { type: 'json_object' }。
 * apiKey 为必填首参（用户自带钥匙，由路由层解析传入）。
 */
async function callChat(
	apiKey: string,
	messages: ChatMessage[],
	opts: ChatOptions,
	fallbackModel: string,
	defaultTimeoutMs: number,
	jsonMode: boolean,
): Promise<string> {
	const baseUrl = (process.env.DASHSCOPE_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
	const model = opts.model ?? fallbackModel;
	const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs;

	const body: Record<string, unknown> = { model, messages, stream: false };
	if (jsonMode) body.response_format = { type: 'json_object' };

	let lastStatus = 0;
	let lastDetail = '';
	for (let attempt = 0; attempt < 2; attempt += 1) {
		if (attempt > 0) await sleep(RETRY_BACKOFF_MS);
		let res: Response;
		try {
			res = await fetch(`${baseUrl}/chat/completions`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (cause) {
			// 超时/网络错误也走一次重试；仍失败则抛 504 语义
			if (attempt === 0) {
				lastStatus = 408;
				lastDetail = cause instanceof Error ? cause.message : String(cause);
				continue;
			}
			const err: AiError = new Error(
				`军师迟迟不回话（超时或网络异常）：${lastDetail || String(cause)}`.slice(0, 200),
			);
			err.status = 504;
			throw err;
		}

		if (!res.ok) {
			lastStatus = res.status;
			lastDetail = await res.text().catch(() => '');
			// 401/403 是钥匙问题，重试无意义，直接抛 AI_KEY_INVALID
			if (res.status === 401 || res.status === 403) throw invalidKeyError(lastDetail);
			// 429/5xx 重试 1 次，其余状态直接抛
			if ((res.status === 429 || res.status >= 500) && attempt === 0) continue;
			throw upstreamError(res.status, lastDetail);
		}

		const data: unknown = await res.json().catch(() => null);
		if (!data) throw upstreamError(res.status, '响应不是合法 JSON');
		return extractContent(data);
	}
	throw upstreamError(lastStatus, lastDetail);
}

/** 文本对话（JSON 模式），apiKey 必填首参 */
export async function chatJSON(
	apiKey: string,
	messages: ChatMessage[],
	opts: ChatOptions = {},
): Promise<string> {
	const full: ChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }, ...messages];
	return callChat(apiKey, full, opts, getDefaultTextModel(), TEXT_TIMEOUT_MS, true);
}

/** 视觉对话：dataUrl 图片 + 文本提示，apiKey 必填首参 */
export async function chatVision(
	apiKey: string,
	dataUrl: string,
	prompt: string,
	opts: ChatOptions = {},
): Promise<string> {
	const messages: ChatMessage[] = [
		{ role: 'system', content: SYSTEM_PROMPT },
		{
			role: 'user',
			content: [
				{ type: 'image_url', image_url: { url: dataUrl } },
				{ type: 'text', text: prompt },
			],
		},
	];
	return callChat(apiKey, messages, opts, getDefaultVisionModel(), VISION_TIMEOUT_MS, true);
}

/** 向量化调用超时 10 秒（比文本对话轻，短超时快失败） */
export const EMBED_TIMEOUT_MS = 10_000;

/** 上游批量硬限：单次最多 10 条，超出内部按 10 条分片串行再按原序合并 */
const EMBED_BATCH_MAX = 10;

/** 请求时声明的向量维度（与 body.dimensions 一致），用于响应自检 */
const EMBED_DIMENSIONS = 1024;

/**
 * 提取 OpenAI 兼容 /embeddings 响应的向量数组，按 index 排序（防上游乱序）。
 * 严格自检（修复(p3)：此前条数零校验，上游少回一条会让向量与内容整体错位并静默落库，
 * 返回空 data 时全部以 NULL 向量落库）：返回条数必须等于输入条数、每条都是维度正确的
 * 非空向量，否则抛与上游错误同类的 AiError（status 502，走既有统一错误中间件）。
 */
function extractEmbeddings(data: unknown, expected: number): number[][] {
	const list = (data as { data?: Array<{ index?: number; embedding?: number[] }> })?.data;
	if (!Array.isArray(list) || list.length !== expected) {
		throw upstreamError(
			200,
			`向量化返回条数不符：期望 ${expected} 条，实际 ${Array.isArray(list) ? list.length : 0} 条`,
		);
	}
	const sorted = [...list]
		.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
		.map((d) => (Array.isArray(d.embedding) ? d.embedding : []));
	for (const vec of sorted) {
		if (vec.length === 0 || vec.length !== EMBED_DIMENSIONS) {
			throw upstreamError(
				200,
				`向量化返回非法向量（空或维度 ${vec.length}，期望 ${EMBED_DIMENSIONS}）`,
			);
		}
	}
	return sorted;
}

/** 单次 embeddings 调用：复刻 callChat 骨架（AbortSignal 超时 / 429·5xx 重试 1 次 / 401·403 拒钥 / 超时 504） */
async function callEmbed(apiKey: string, texts: string[]): Promise<number[][]> {
	const baseUrl = (process.env.DASHSCOPE_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
	const model = process.env.AI_EMBED_MODEL ?? 'text-embedding-v4';
	const body = { model, input: texts, dimensions: EMBED_DIMENSIONS };

	let lastStatus = 0;
	let lastDetail = '';
	for (let attempt = 0; attempt < 2; attempt += 1) {
		if (attempt > 0) await sleep(RETRY_BACKOFF_MS);
		let res: Response;
		try {
			res = await fetch(`${baseUrl}/embeddings`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(EMBED_TIMEOUT_MS),
			});
		} catch (cause) {
			// 超时/网络错误也走一次重试；仍失败则抛 504 语义
			if (attempt === 0) {
				lastStatus = 408;
				lastDetail = cause instanceof Error ? cause.message : String(cause);
				continue;
			}
			const err: AiError = new Error(
				`军师向量化迷路了（超时或网络异常）：${lastDetail || String(cause)}`.slice(0, 200),
			);
			err.status = 504;
			throw err;
		}

		if (!res.ok) {
			lastStatus = res.status;
			lastDetail = await res.text().catch(() => '');
			// 401/403 是钥匙问题，重试无意义，直接抛 AI_KEY_INVALID
			if (res.status === 401 || res.status === 403) throw invalidKeyError(lastDetail);
			// 429/5xx 重试 1 次，其余状态直接抛
			if ((res.status === 429 || res.status >= 500) && attempt === 0) continue;
			throw upstreamError(res.status, lastDetail);
		}

		const data: unknown = await res.json().catch(() => null);
		if (!data) throw upstreamError(res.status, '响应不是合法 JSON');
		return extractEmbeddings(data, texts.length);
	}
	throw upstreamError(lastStatus, lastDetail);
}

/**
 * 三期向量化：apiKey 必填首参（用户自带钥匙，与 chat 同源）。
 * 一次来超过 10 条时，内部按 10 条分片串行调用（上游批量硬限），按原序合并返回。
 * 每个分片在 callEmbed 内自检「返回条数 == 输入条数」，合并后总量必然与输入对齐。
 */
export async function embed(apiKey: string, texts: string[]): Promise<number[][]> {
	if (texts.length > EMBED_BATCH_MAX) {
		const merged: number[][] = [];
		for (let start = 0; start < texts.length; start += EMBED_BATCH_MAX) {
			const part = await callEmbed(apiKey, texts.slice(start, start + EMBED_BATCH_MAX));
			merged.push(...part);
		}
		return merged;
	}
	return callEmbed(apiKey, texts);
}

/* ------------------- 四期阶段 3：Agent Harness 加性新增 -------------------
 * 以下全部为新增函数/类型，上方旧函数一行未动。
 * chatTools / chatPlain / chatStream 复刻 callChat 骨架：
 * AbortSignal 超时 / 429·5xx 重试 1 次（退避 1s）/ 401·403 → AI_KEY_INVALID / 超时 504。
 */

/** Agent 循环用的宽松消息类型：额外容纳 tool 角色与 tool_calls 回传结构 */
export interface AgentChatMessage {
	role: 'system' | 'user' | 'assistant' | 'tool';
	content: unknown;
	/** assistant 轮的工具调用回传（OpenAI function calling 原格式） */
	tool_calls?: unknown;
	/** tool 轮对应的调用 id */
	tool_call_id?: string;
	/** tool 轮的工具名 */
	name?: string;
}

/** OpenAI function calling 工具定义 */
export interface ChatToolDef {
	type: 'function';
	function: { name: string; description: string; parameters: Record<string, unknown> };
}

/** chatTools 解析后的单次工具调用：arguments 已 JSON.parse（畸形参数降级为空对象） */
export interface ParsedToolCall {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

/** 上游 usage 用量（缺省字段归 0） */
export interface UsageInfo {
	prompt_tokens: number;
	completion_tokens: number;
	total_tokens: number;
}

export interface ChatToolsOutcome {
	model: string;
	content: string;
	toolCalls: ParsedToolCall[];
	usage?: UsageInfo;
}

export interface ChatPlainOutcome {
	model: string;
	content: string;
	usage?: UsageInfo;
}

/** 新调用统一选项：在旧 ChatOptions 上加可外接 AbortSignal（Agent 整轮截止/客户端断连用） */
export interface AgentCallOptions extends ChatOptions {
	signal?: AbortSignal;
}

/** 流式整段读取上限 60 秒（增量持续到达也算总时长，Agent 循环另有 240s 整体截止） */
export const STREAM_TIMEOUT_MS = 60_000;

/**
 * Agent 循环中间轮默认模型：取文本模型白名单最低档（默认目录即 qwen-flash，快而省）。
 * AGENT_LOOP_MODEL 环境变量可显式覆盖（必须在白名单内，非法值忽略）。
 */
export function getAgentLoopModel(): string {
	const options = getTextModelOptions();
	const configured = process.env.AGENT_LOOP_MODEL;
	if (configured && options.includes(configured)) return configured;
	return options[0];
}

/** 组合外部信号与超时：任一触发即中断 */
function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** 提取 usage（字段缺失/非数值一律归 0；整体缺失返回 undefined） */
function extractUsage(data: unknown): UsageInfo | undefined {
	const usage = (data as { usage?: Record<string, unknown> })?.usage;
	if (!usage || typeof usage !== 'object') return undefined;
	const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
	return {
		prompt_tokens: num(usage.prompt_tokens),
		completion_tokens: num(usage.completion_tokens),
		total_tokens: num(usage.total_tokens),
	};
}

/** 提取首条消息的正文 + 工具调用；arguments 非法 JSON 降级空对象（由工具校验环节回错让模型修正） */
function extractToolOutcome(data: unknown): { content: string; toolCalls: ParsedToolCall[] } {
	const message = (data as { choices?: Array<{ message?: Record<string, unknown> }> })
		?.choices?.[0]?.message;
	const content = typeof message?.content === 'string' ? message.content : '';
	const rawCalls = Array.isArray(message?.tool_calls)
		? (message!.tool_calls as Array<Record<string, unknown>>)
		: [];
	const toolCalls: ParsedToolCall[] = [];
	rawCalls.forEach((call, index) => {
		const fn = call?.function as Record<string, unknown> | undefined;
		if (!fn || typeof fn.name !== 'string' || fn.name === '') return;
		let args: Record<string, unknown> = {};
		if (typeof fn.arguments === 'string' && fn.arguments.trim() !== '') {
			try {
				const parsed: unknown = JSON.parse(fn.arguments);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					args = parsed as Record<string, unknown>;
				}
			} catch {
				// 畸形参数保持空对象：run 阶段的必填校验会把错误喂回模型
			}
		}
		toolCalls.push({
			id: typeof call.id === 'string' && call.id !== '' ? call.id : `call_${index}`,
			name: fn.name,
			arguments: args,
		});
	});
	return { content, toolCalls };
}

/**
 * 通用结构化调用（chatTools / chatPlain 共用内核）：完整复刻 callChat 的重试/拒钥/超时骨架，
 * 区别仅在返回上游原始 JSON（由外层提取正文/工具调用/usage）与可附带 tools、可外接 signal。
 */
async function callChatStructured(
	apiKey: string,
	messages: AgentChatMessage[],
	opts: AgentCallOptions,
	fallbackModel: string,
	defaultTimeoutMs: number,
	extraBody: Record<string, unknown>,
): Promise<unknown> {
	const baseUrl = (process.env.DASHSCOPE_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
	const model = opts.model ?? fallbackModel;
	const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs;
	const body: Record<string, unknown> = { model, messages, stream: false, ...extraBody };

	let lastStatus = 0;
	let lastDetail = '';
	for (let attempt = 0; attempt < 2; attempt += 1) {
		if (opts.signal?.aborted) break;
		if (attempt > 0) await sleep(RETRY_BACKOFF_MS);
		if (opts.signal?.aborted) break;
		let res: Response;
		try {
			res = await fetch(`${baseUrl}/chat/completions`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify(body),
				signal: withTimeout(opts.signal, timeoutMs),
			});
		} catch (cause) {
			if (opts.signal?.aborted) throw cause;
			// 超时/网络错误也走一次重试；仍失败则抛 504 语义
			if (attempt === 0) {
				lastStatus = 408;
				lastDetail = cause instanceof Error ? cause.message : String(cause);
				continue;
			}
			const err: AiError = new Error(
				`军师迟迟不回话（超时或网络异常）：${lastDetail || String(cause)}`.slice(0, 200),
			);
			err.status = 504;
			throw err;
		}

		if (!res.ok) {
			lastStatus = res.status;
			lastDetail = await res.text().catch(() => '');
			// 401/403 是钥匙问题，重试无意义，直接抛 AI_KEY_INVALID
			if (res.status === 401 || res.status === 403) throw invalidKeyError(lastDetail);
			// 429/5xx 重试 1 次，其余状态直接抛
			if ((res.status === 429 || res.status >= 500) && attempt === 0) continue;
			throw upstreamError(res.status, lastDetail);
		}

		const data: unknown = await res.json().catch(() => null);
		if (!data) throw upstreamError(res.status, '响应不是合法 JSON');
		return data;
	}
	throw upstreamError(lastStatus, lastDetail);
}

/**
 * 工具调用轮（非 JSON 模式）：请求体带 OpenAI function calling 格式 tools。
 * 不注入旧 SYSTEM_PROMPT——system 消息完全由调用方（Agent 人设）装配。
 */
export async function chatTools(
	apiKey: string,
	messages: AgentChatMessage[],
	tools: ChatToolDef[],
	opts: AgentCallOptions = {},
): Promise<ChatToolsOutcome> {
	const model = opts.model ?? getAgentLoopModel();
	const data = await callChatStructured(
		apiKey,
		messages,
		{ ...opts, model },
		getAgentLoopModel(),
		TEXT_TIMEOUT_MS,
		tools.length > 0 ? { tools } : {},
	);
	const { content, toolCalls } = extractToolOutcome(data);
	const usage = extractUsage(data);
	return { model, content, toolCalls, ...(usage ? { usage } : {}) };
}

/** 自由对话（非 JSON 模式）：不注入旧 SYSTEM_PROMPT，返回正文 + usage */
export async function chatPlain(
	apiKey: string,
	messages: AgentChatMessage[],
	opts: AgentCallOptions = {},
): Promise<ChatPlainOutcome> {
	const model = opts.model ?? getDefaultTextModel();
	const data = await callChatStructured(
		apiKey,
		messages,
		{ ...opts, model },
		getDefaultTextModel(),
		TEXT_TIMEOUT_MS,
		{},
	);
	const content = extractContent(data);
	const usage = extractUsage(data);
	return { model, content, ...(usage ? { usage } : {}) };
}

/**
 * 流式对话（stream:true）：fetch ReadableStream 逐行解析 SSE 分片
 * （data: 行累积增量、[DONE] 终止），增量文本经 onDelta 回调，返回完整正文 + usage。
 * 重试语义：仅在「尚未吐出任何增量」时才对网络/429/5xx 重试 1 次（已吐字无法回放）；
 * 中途断流且已有增量 → 返回已获内容（优雅截断）；无增量 → 抛同款 AiError（504）。
 */
export async function chatStream(
	apiKey: string,
	messages: AgentChatMessage[],
	opts: AgentCallOptions,
	onDelta: (delta: string) => void,
): Promise<ChatPlainOutcome> {
	const baseUrl = (process.env.DASHSCOPE_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
	const model = opts.model ?? getDefaultTextModel();
	const timeoutMs = opts.timeoutMs ?? STREAM_TIMEOUT_MS;
	const body = {
		model,
		messages,
		stream: true,
		stream_options: { include_usage: true },
	};

	let emitted = false;
	let lastStatus = 0;
	let lastDetail = '';
	for (let attempt = 0; attempt < 2; attempt += 1) {
		if (opts.signal?.aborted) break;
		if (attempt > 0) await sleep(RETRY_BACKOFF_MS);
		if (opts.signal?.aborted) break;
		let res: Response;
		try {
			res = await fetch(`${baseUrl}/chat/completions`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify(body),
				signal: withTimeout(opts.signal, timeoutMs),
			});
		} catch (cause) {
			if (opts.signal?.aborted) throw cause;
			if (!emitted && attempt === 0) {
				lastStatus = 408;
				lastDetail = cause instanceof Error ? cause.message : String(cause);
				continue;
			}
			const err: AiError = new Error(
				`军师流式卡壳了（超时或网络异常）：${lastDetail || String(cause)}`.slice(0, 200),
			);
			err.status = 504;
			throw err;
		}

		if (!res.ok) {
			lastStatus = res.status;
			lastDetail = await res.text().catch(() => '');
			if (res.status === 401 || res.status === 403) throw invalidKeyError(lastDetail);
			if (!emitted && (res.status === 429 || res.status >= 500) && attempt === 0) continue;
			throw upstreamError(res.status, lastDetail);
		}
		if (!res.body) throw upstreamError(res.status, '流式响应缺少正文流');

		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let buffer = '';
		let content = '';
		let usage: UsageInfo | undefined;
		let done = false;
		const processLine = (rawLine: string): void => {
			const line = rawLine.trim();
			if (line === '' || !line.startsWith('data:')) return;
			const payload = line.slice(5).trim();
			if (payload === '[DONE]') {
				done = true;
				return;
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(payload);
			} catch {
				return;
			}
			const frame = parsed as {
				choices?: Array<{ delta?: { content?: unknown } }>;
				usage?: unknown;
			};
			const frameUsage = extractUsage(frame);
			if (frameUsage) usage = frameUsage;
			const delta = frame.choices?.[0]?.delta?.content;
			if (typeof delta === 'string' && delta !== '') {
				emitted = true;
				content += delta;
				onDelta(delta);
			}
		};
		try {
			while (!done) {
				const piece = await reader.read();
				if (piece.done) {
					buffer += decoder.decode();
					if (buffer.trim() !== '') processLine(buffer);
					buffer = '';
					break;
				}
				buffer += decoder.decode(piece.value, { stream: true });
				let newline = buffer.indexOf('\n');
				while (newline !== -1 && !done) {
					const rawLine = buffer.slice(0, newline);
					buffer = buffer.slice(newline + 1);
					newline = buffer.indexOf('\n');
					processLine(rawLine);
				}
			}
		} catch (cause) {
			// 中途断流：已吐增量 → 优雅截断返回既有内容；颗粒无收 → 抛 504 语义
			if (content !== '') return { model, content, ...(usage ? { usage } : {}) };
			const err: AiError = new Error(
				`军师流式断片了：${cause instanceof Error ? cause.message : String(cause)}`.slice(
					0,
					200,
				),
			);
			err.status = 504;
			throw err;
		} finally {
			await reader.cancel().catch(() => undefined);
			try {
				reader.releaseLock();
			} catch {
				// already released
			}
		}
		return { model, content, ...(usage ? { usage } : {}) };
	}
	throw upstreamError(lastStatus, lastDetail);
}
