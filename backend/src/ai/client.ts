/**
 * DashScope（OpenAI 兼容模式）原生 fetch 客户端，零新依赖。
 * 模块加载零副作用：所有配置惰性读取环境变量，Key 缺失在请求期才抛错。
 */

/** 与 app.ts 的 ApiError 同构：被统一错误中间件收敛为 { error } */
export interface AiError extends Error {
	status?: number;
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
const SYSTEM_PROMPT = '你是「牛马军师」，只输出合法 JSON，绝不输出多余文字。';

/** 文本调用 20 秒 / 视觉调用 25 秒（函数时长上限 300 秒，预算充裕） */
export const TEXT_TIMEOUT_MS = 20_000;
export const VISION_TIMEOUT_MS = 25_000;

/** 429/5xx 重试 1 次前的退避时间 */
const RETRY_BACKOFF_MS = 1_000;

function envList(name: string, fallback: string[]): string[] {
	const raw = process.env[name];
	if (!raw) return [...fallback];
	const list = raw.split(',').map((s) => s.trim()).filter((s) => s !== '');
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

/** 请求期断言：Key 缺失 → 503 语义错误（被统一错误中间件收敛为 { error }） */
function requireApiKey(): string {
	const key = process.env.DASHSCOPE_API_KEY;
	if (!key) {
		const err: AiError = new Error('服务端还没配 AI 钥匙（DASHSCOPE_API_KEY），快找管理员要一个');
		err.status = 503;
		throw err;
	}
	return key;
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
 */
async function callChat(
	messages: ChatMessage[],
	opts: ChatOptions,
	fallbackModel: string,
	defaultTimeoutMs: number,
	jsonMode: boolean,
): Promise<string> {
	const apiKey = requireApiKey();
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
			const err: AiError = new Error(`军师迟迟不回话（超时或网络异常）：${lastDetail || String(cause)}`.slice(0, 200));
			err.status = 504;
			throw err;
		}

		if (!res.ok) {
			lastStatus = res.status;
			lastDetail = await res.text().catch(() => '');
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

/** 文本对话（JSON 模式） */
export async function chatJSON(messages: ChatMessage[], opts: ChatOptions = {}): Promise<string> {
	const full: ChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }, ...messages];
	return callChat(full, opts, getDefaultTextModel(), TEXT_TIMEOUT_MS, true);
}

/** 视觉对话：dataUrl 图片 + 文本提示 */
export async function chatVision(dataUrl: string, prompt: string, opts: ChatOptions = {}): Promise<string> {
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
	return callChat(messages, opts, getDefaultVisionModel(), VISION_TIMEOUT_MS, true);
}

/** 二期锚点：向量化（pgvector 已在 schema 预留）。本期未实现。 */
export async function embed(_texts: string[]): Promise<number[][]> {
	const err: AiError = new Error('embed 尚未实现（二期锚点）');
	err.status = 501;
	throw err;
}
