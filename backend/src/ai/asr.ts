/**
 * 四期阶段 7：百炼语音识别（ASR）客户端，零新依赖。
 * 复刻 client.ts callChat / rerank.ts callRerank 骨架：AbortSignal 超时 15s、429·5xx 重试 1 次（退避 1s）、
 * 401·403 → AI_KEY_INVALID（400）、超时/网络异常 → 504、其余上游异常 → 503（本仓库既有错误语义，零新增）。
 *
 * 为什么走百炼「原生端点」而不是 compatible-mode：
 * OpenAI 兼容模式的 audio/transcriptions 只接受公网可访问 URL，不收 base64；
 * 前端录音是浏览器现采的 WAV，没有公网地址，只能用原生多模态端点的 Base64 Data URL 形态
 * （data:audio/wav;base64,...，官方限制编码后 ≤10MB）。
 * 端点：POST https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation
 * 请求体：{ model, input: { messages: [{ role:'user', content:[{ audio: <data-uri> }] }] },
 *          parameters: { asr_options: { language, enable_itn } } }
 * 响应：qwen3-asr-flash 走标准多模态形状 output.choices[0].message.content（字符串或 [{ text }] 列表）；
 *      另有 ASR 变体在同一端点返回异形 output.text / output.output.sentence.text，extractAsrText 一并兜住。
 *
 * 与 rerank 的「绝不抛」不同：转写是用户主动触发的同步操作，失败必须让用户知道原因，
 * 因此本模块按 callChat 的语义向上抛 AiError，由路由的 next(err) 交给统一错误中间件。
 */
import type { AiError } from './client.js';
import { flagOff } from '../flags.js';

/** 转写超时 15 秒：≤60s 音频的识别通常 1~3s 回，15s 足够兜住排队抖动，再长就该快失败 */
const ASR_TIMEOUT_MS = 15_000;

/** 429/5xx 重试 1 次前的退避时间（与 client.ts / rerank.ts 同款） */
const RETRY_BACKOFF_MS = 1_000;

/** 百炼原生多模态生成端点（不是 compatible-mode） */
const ASR_URL =
	'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';

/** 默认识别模型：qwen3-asr-flash（≤5 分钟音频，支持 Base64 Data URL，中文效果与价格都合适） */
const DEFAULT_ASR_MODEL = 'qwen3-asr-flash';

/** 默认白名单：只放已核实能走原生多模态端点 + base64 的模型；AI_ASR_MODELS 可逗号分隔覆盖 */
const DEFAULT_ASR_MODELS = ['qwen3-asr-flash'];

/** 识别语种（AI_ASR_LANGUAGE 可覆盖，默认中文） */
const DEFAULT_ASR_LANGUAGE = 'zh';

function envList(name: string, fallback: string[]): string[] {
	const raw = process.env[name];
	if (!raw || raw.trim() === '') return fallback;
	const list = raw
		.split(',')
		.map((s) => s.trim())
		.filter((s) => s !== '');
	return list.length > 0 ? list : fallback;
}

/** ASR 模型白名单（路由层 400 校验用） */
export function getAsrModelOptions(): string[] {
	return envList('AI_ASR_MODELS', DEFAULT_ASR_MODELS);
}

/** ASR 默认档：AI_ASR_MODEL 命中白名单才生效，否则取白名单首项 */
export function getDefaultAsrModel(): string {
	const configured = process.env.AI_ASR_MODEL;
	const options = getAsrModelOptions();
	if (configured && options.includes(configured)) return configured;
	return options.includes(DEFAULT_ASR_MODEL) ? DEFAULT_ASR_MODEL : options[0];
}

/** 上游 401/403：钥匙被拒——与 client.ts invalidKeyError 同构（该工具未导出，本地复刻） */
function invalidKeyError(detail: string): AiError {
	const err: AiError = new Error(`这把钥匙开不了门（上游拒绝鉴权）：${detail.slice(0, 200)}`);
	err.status = 400;
	err.code = 'AI_KEY_INVALID';
	return err;
}

/** 上游其他异常 → 503（本仓库既有语义；不引入 502，避免新增错误码面） */
function upstreamError(status: number, detail: string): AiError {
	const err: AiError = new Error(`军师的耳朵罢工了（上游 ${status}）：${detail.slice(0, 200)}`);
	err.status = 503;
	return err;
}

/** 超时/网络异常 → 504 */
function timeoutError(detail: string): AiError {
	const err: AiError = new Error(`军师听了半天没听清（超时或网络异常）：${detail.slice(0, 200)}`);
	err.status = 504;
	return err;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface TranscribeOptions {
	/** 覆盖识别模型（须已在白名单内，路由层已校验） */
	model?: string;
	/** 覆盖语种，默认 zh */
	language?: string;
	/** 是否做逆文本正规化（把"一百二十三"写成 123），默认开 */
	enableItn?: boolean;
}

/** 转写结果：text 为识别全文（无语音内容时为空串），usage 供后续计费口径留档 */
export interface TranscribeResult {
	text: string;
	usage: { inputTokens: number; outputTokens: number };
}

/**
 * 从上游响应里抠出识别文本，容错三种形状（对齐 extractRerankResults 的严格自检风格）：
 * 1) 标准多模态：output.choices[0].message.content —— string 或 [{ text }] 数组
 * 2) 部分 ASR 变体：output.text
 * 3) 录音文件识别变体：output.output.sentence.text
 * 三种都抠不到但响应带 output → 判定为「识别为空」返回空串（不抛，交给路由回 { text: '' }）；
 * 连 output 都没有 → 响应形状非法，抛 503。
 */
function extractAsrText(data: unknown): string {
	const output = (data as { output?: unknown } | null)?.output;
	if (output === undefined || output === null) {
		throw upstreamError(200, '响应里没有 output 字段（形状非法）');
	}

	const choices = (output as { choices?: Array<{ message?: { content?: unknown } }> }).choices;
	if (Array.isArray(choices) && choices.length > 0) {
		const content = choices[0]?.message?.content;
		if (typeof content === 'string') return content.trim();
		if (Array.isArray(content)) {
			return content
				.map((part) => {
					const text = (part as { text?: unknown } | null)?.text;
					return typeof text === 'string' ? text : '';
				})
				.join('')
				.trim();
		}
	}

	const flat = (output as { text?: unknown }).text;
	if (typeof flat === 'string') return flat.trim();

	const sentence = (output as { output?: { sentence?: { text?: unknown } } }).output?.sentence
		?.text;
	if (typeof sentence === 'string') return sentence.trim();

	return '';
}

/** 抠 usage（缺省/非法一律 0，绝不影响主流程） */
function extractAsrUsage(data: unknown): { inputTokens: number; outputTokens: number } {
	const usage = (data as { usage?: { input_tokens?: unknown; output_tokens?: unknown } } | null)
		?.usage;
	const toInt = (v: unknown): number =>
		typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0;
	return { inputTokens: toInt(usage?.input_tokens), outputTokens: toInt(usage?.output_tokens) };
}

/**
 * 单次转写调用：复刻 callChat 骨架（超时 15s / 429·5xx 重试 1 次 / 401·403 拒钥 / 超时 504）。
 * @param apiKey 必填首参：用户自带钥匙（路由层由 resolveUserKey 解析）
 * @param base64Wav 16kHz·mono·16bit WAV 的纯 base64（不含 data: 前缀，路由层已剥离校验）
 */
async function callAsr(
	apiKey: string,
	base64Wav: string,
	opts: TranscribeOptions,
): Promise<TranscribeResult> {
	const model = opts.model ?? getDefaultAsrModel();
	const body = {
		model,
		input: {
			messages: [
				{
					role: 'user',
					content: [{ audio: `data:audio/wav;base64,${base64Wav}` }],
				},
			],
		},
		parameters: {
			asr_options: {
				language: opts.language ?? process.env.AI_ASR_LANGUAGE ?? DEFAULT_ASR_LANGUAGE,
				enable_itn: opts.enableItn ?? true,
			},
		},
	};

	let lastStatus = 0;
	let lastDetail = '';
	for (let attempt = 0; attempt < 2; attempt += 1) {
		if (attempt > 0) await sleep(RETRY_BACKOFF_MS);
		let res: Response;
		try {
			res = await fetch(ASR_URL, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(ASR_TIMEOUT_MS),
			});
		} catch (cause) {
			if ((cause as { name?: string })?.name === 'AbortError')
				throw timeoutError(String(cause));
			const detail = cause instanceof Error ? cause.message : String(cause);
			// 超时/网络错误也走一次重试；仍失败则抛 504 语义
			if (attempt === 0) {
				lastStatus = 408;
				lastDetail = detail;
				continue;
			}
			throw timeoutError(lastDetail || detail);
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
		return { text: extractAsrText(data), usage: extractAsrUsage(data) };
	}
	// 两次都被 429/5xx 挡住：按上游异常抛（503）
	if (lastStatus === 408) throw timeoutError(lastDetail);
	throw upstreamError(lastStatus, lastDetail);
}

/**
 * 语音转写入口。
 * AI_ASR=off 逃生门在此静默降级：抛 503 语义错误，路由据此回既有错误体，前端提示改手输。
 * 除此之外任何失败都按 AiError 上抛（400 AI_KEY_INVALID / 503 / 504），不吞错。
 */
export async function transcribe(
	apiKey: string,
	base64Wav: string,
	opts: TranscribeOptions = {},
): Promise<TranscribeResult> {
	if (flagOff('AI_ASR')) {
		const err: AiError = new Error('语音输入今天歇工（AI_ASR=off），先手打吧 ⌨️');
		err.status = 503;
		throw err;
	}
	if (typeof apiKey !== 'string' || apiKey.trim() === '') {
		const err: AiError = new Error('军师要你自己的钥匙：去设置中心配一个百炼 Key');
		err.status = 402;
		err.code = 'AI_KEY_REQUIRED';
		throw err;
	}
	return callAsr(apiKey, base64Wav, opts);
}
