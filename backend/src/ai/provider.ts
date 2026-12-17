/**
 * 任务 #83：Vercel AI SDK — DashScope（通义千问）OpenAI 兼容 provider 配置。
 *
 * 渐进式引入 AI SDK 的基础设施层：本模块只做「配置 + 工厂 + 错误映射」，
 * 不改变任何现有调用点——PoC 迁移仅在 routes/ai.ts 单个端点上验证，
 * chat.ts 因自定义 SSE 帧协议 + 工具调用循环 + 前端契约深度耦合，评估结论是不迁移。
 *
 * 与既有 ai/client.ts 手写 fetch 客户端的关系：
 * - 保留 client.ts：chatJSON/chatVision/chatStream/chatTools/chatPlain/embed 等所有既有调用点原样不动；
 *   模型白名单读取（getTextModelOptions / getDefaultTextModel / getAgentLoopModel）仍走 client.ts，
 *   保持单一真相源，避免两处目录漂移。
 * - 新增 provider.ts：AI SDK 生态入口，供新代码或已迁移端点使用；
 *   DASHSCOPE_BASE_URL 环境变量与 client.ts 同源惰性读取，不静态化到 env.ts。
 *
 * 关键约束：
 * 1. 用户自带钥匙（二期阶段 1）：apiKey 每次请求由 resolveUserKey 解析，
 *    故主入口是 createDashscopeProvider(apiKey) 工厂，而非模块级单例。
 *    模块级 dashscope 单例仅在共享钥匙可用时有意义（后台脚本 / AI_SHARED_KEY_FALLBACK=on 场景）。
 * 2. 模块加载零副作用：apiKey 缺失时以空串占位（createOpenAI 允许），import 期不 crash，
 *    真正调用被上游 401 后经 mapAiSdkError 映射为既有 AI_KEY_INVALID 语义——
 *    与 client.ts 惰性抛错语义逐条对齐。
 * 3. 错误语义零新增：所有 AI SDK 抛出的 APICallError / TimeoutError 必须经 mapAiSdkError
 *    转成 AiError（400 AI_KEY_INVALID / 502 上游异常 / 504 超时），
 *    否则会被 app.ts 全局错误中间件按 500 处理，破坏「钥匙失效引导用户去设置中心」等既有 UX 契约。
 */
import { createOpenAI, type OpenAIProvider } from '@ai-sdk/openai';
import { APICallError, type LanguageModel } from 'ai';
import { env } from '../env.js';
import type { AiError } from './client.js';

/** DashScope 兼容模式默认 baseURL（与 client.ts DEFAULT_BASE_URL 逐字节一致） */
export const DEFAULT_DASHSCOPE_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

/**
 * 常用文本模型 id 常量（沿用 client.ts DEFAULT_TEXT_MODELS 目录，便利导出）。
 * 生产选模请一律走 client.ts 的 getTextModelOptions/getDefaultTextModel（环境变量可覆盖）。
 */
export const QWEN_FLASH = 'qwen-flash';
export const QWEN_TURBO = 'qwen-turbo';
export const QWEN_PLUS = 'qwen-plus';
export const QWEN_MAX = 'qwen-max';
export const QWEN_LONG = 'qwen-long';

/** 视觉模型 id 常量 */
export const QWEN_VL_PLUS = 'qwen-vl-plus';
export const QWEN_VL_MAX = 'qwen-vl-max';

/** 惰性读取 baseURL：与 client.ts 同源（DASHSCOPE_BASE_URL 环境变量可覆盖），去掉尾部斜杠 */
function resolveBaseURL(): string {
	return (process.env.DASHSCOPE_BASE_URL ?? DEFAULT_DASHSCOPE_BASE_URL).replace(/\/+$/, '');
}

/**
 * 主入口：为一次请求（一把 apiKey）创建 DashScope provider。
 * 每次调用返回新实例——createOpenAI 内部无重资源（仅闭包配置），短命对象即可；
 * 若后续压测发现 GC 抖动再做 LRU 缓存（当前 QPS 远未到瓶颈，不做过度设计）。
 */
export function createDashscopeProvider(apiKey: string): OpenAIProvider {
	return createOpenAI({
		baseURL: resolveBaseURL(),
		apiKey,
		// name 覆盖默认的 'openai'：让 AI SDK 报错/日志里出现 'dashscope' 便于诊断
		name: 'dashscope',
	});
}

/**
 * 便利入口：模块级单例，用共享钥匙（env.DASHSCOPE_API_KEY）。
 * 仅供后台脚本 / AI_SHARED_KEY_FALLBACK=on 且不需要用户钥匙隔离的场景使用；
 * 请求期用户钥匙请一律走 createDashscopeProvider(apiKey)。
 *
 * apiKey 缺失时以空串占位：createOpenAI 允许 apiKey 为空，import 期不 crash，
 * 真正调用会被上游 401 后由 mapAiSdkError 映射为 AI_KEY_INVALID（与 client.ts 语义一致）。
 */
export const dashscope: OpenAIProvider = createDashscopeProvider(env.DASHSCOPE_API_KEY ?? '');

/**
 * 便利模型实例：仅在共享钥匙可用时有意义（等价于 dashscope('qwen-plus')）。
 * 请求期动态选模请用 createDashscopeProvider(apiKey)(modelId)——用户钥匙隔离要求下
 * 绝不能直接把这些实例喂给 generateText（会绕过 resolveUserKey，共享钥匙漏给所有用户）。
 */
export const qwenPlus: LanguageModel = dashscope.chat(QWEN_PLUS);
export const qwenTurbo: LanguageModel = dashscope.chat(QWEN_TURBO);
export const qwenMax: LanguageModel = dashscope.chat(QWEN_MAX);
export const qwenFlash: LanguageModel = dashscope.chat(QWEN_FLASH);
export const qwenLong: LanguageModel = dashscope.chat(QWEN_LONG);
export const qwenVlPlus: LanguageModel = dashscope.chat(QWEN_VL_PLUS);
export const qwenVlMax: LanguageModel = dashscope.chat(QWEN_VL_MAX);

/**
 * 判定是否为 AbortSignal.timeout() 触发的 TimeoutError（DOMException 名称 'TimeoutError'）
 * 或用户主动 abort 的 AbortError。Node 22 下 DOMException 已全局可用，instanceof 判定即可；
 * 兜底走 name 字段字符串比较（防跨 realm/沙箱环境 instanceof 失败）。
 */
function isAbortError(err: unknown): boolean {
	if (typeof DOMException !== 'undefined' && err instanceof DOMException) {
		return err.name === 'TimeoutError' || err.name === 'AbortError';
	}
	const name = (err as { name?: unknown } | null)?.name;
	return name === 'TimeoutError' || name === 'AbortError';
}

/**
 * AI SDK 错误 → 既有 AiError 语义映射（与 client.ts callChat 的 status/code 逐条对齐）：
 * - APICallError.statusCode 401/403 → 400 AI_KEY_INVALID（钥匙被上游拒）
 * - APICallError.statusCode 408/504 或 TimeoutError/AbortError → 504（超时或网络异常）
 * - 其余 APICallError（含 429/5xx/未知状态）→ 502（上游异常）
 * - 非 APICallError 且非 abort（AI SDK 内部错误 / 未知异常）→ 原样透传，
 *   由上层错误中间件按 500 处理（不掩盖编程错误，避免静默降级掩盖 bug）。
 *
 * 为什么必须映射：路由层的 next(err) 交给 app.ts 全局错误中间件，
 * 中间件识别 AiError.status/.code 生成对应的 HTTP 响应；如果直接抛 APICallError，
 * 中间件会一律按 500 处理，破坏「402 AI_KEY_REQUIRED / 400 AI_KEY_INVALID / 502 / 504」
 * 的既有 UX 契约（前端 useChat/useAiDraft 依赖 status/code 做差异化提示）。
 */
export function mapAiSdkError(err: unknown): unknown {
	// 超时/主动 abort：AI SDK 不一定包成 APICallError（fetch 层直接抛 DOMException），单独处理
	if (isAbortError(err)) {
		const mapped: AiError = new Error(
			`军师迟迟不回话（超时或网络异常）：${(err as Error).message ?? 'aborted'}`.slice(
				0,
				200,
			),
		);
		mapped.status = 504;
		return mapped;
	}
	if (!APICallError.isInstance(err)) return err;
	const status = err.statusCode ?? 0;
	const rawDetail = err.responseBody ?? err.message ?? '';
	const detail = (typeof rawDetail === 'string' ? rawDetail : JSON.stringify(rawDetail)).slice(
		0,
		200,
	);
	const mapped: AiError = new Error('');
	if (status === 401 || status === 403) {
		mapped.message = `这把钥匙开不了门（上游拒绝鉴权）：${detail}`;
		mapped.status = 400;
		mapped.code = 'AI_KEY_INVALID';
		return mapped;
	}
	if (status === 408 || status === 504) {
		mapped.message = `军师迟迟不回话（超时或网络异常）：${detail}`;
		mapped.status = 504;
		return mapped;
	}
	mapped.message = `军师出师不利（上游 ${status || 'unknown'}）：${detail}`;
	mapped.status = 502;
	return mapped;
}
