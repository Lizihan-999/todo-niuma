/**
 * 四期阶段 7：token 牌价表与费用换算（前端纯静态模块）。
 * 零依赖、不触网、不含任何密钥——纯查表算术，随 ChatPanel 懒加载 chunk 一起按需下载。
 *
 * 单价口径：**人民币元 / 每 1000 token**（官方牌价是「元 / 每百万 token」，此处已除以 1000）。
 * 牌价来源：阿里云百炼「模型价格」页，中国内地部署、华北2（北京）地域、原价（不含 Batch 5 折与
 * 上下文缓存折扣——促销随时可下线，计价取原价，宁可略计不漏计）。
 *
 * 未知模型策略：不抛错、不给 0，一律走保守兜底单价（qwen-max 档）并把 estimated 置 true，
 * 由 UI 标注「估算」——账可以粗，但不能装作精确。
 */

/** 每千 token 的输入/输出单价（元） */
export interface TokenPrice {
	inputPerK: number;
	outputPerK: number;
}

/** 按音频秒数计价的模型（元/秒）：ASR/TTS 没有 in/out token 之分 */
export interface SecondPrice {
	cnyPerSecond: number;
}

/** 一次费用换算的完整明细（含算式各项，便于 UI 展开与人工复核） */
export interface CostEstimate {
	/** 合计金额（元，保留 9 位小数后由 formatCny 决定显示精度） */
	cny: number;
	inputCny: number;
	outputCny: number;
	tokensIn: number;
	tokensOut: number;
	/** 实际用于计价的模型 id（未知模型时为兜底档名） */
	model: string;
	inputPerK: number;
	outputPerK: number;
	/** true = 走了兜底价或模型未知，UI 须标注「估算」 */
	estimated: boolean;
}

/**
 * 精确名条目（元/千 token）。核实于百炼模型价格页（中国内地·北京）：
 * - qwen-flash：¥0.15/¥1.5 每百万（0<Token≤128K 首档）→ 0.00015/0.0015 每千
 * - qwen-turbo：¥0.3/¥0.6 每百万（非思考模式）→ 0.0003/0.0006 每千
 * - qwen-plus：¥0.8/¥2 每百万（0<Token≤128K 首档、非思考）→ 0.0008/0.002 每千
 * - qwen-max：¥2.4/¥9.6 每百万（无阶梯）→ 0.0024/0.0096 每千
 * - qwen-vl-plus：¥0.8/¥2 每百万（无阶梯）→ 0.0008/0.002 每千
 * - qwen-vl-max：¥1.6/¥4 每百万（无阶梯）→ 0.0016/0.004 每千
 * - text-embedding-v4：¥0.5/百万输入，输出不计费 → 0.0005/0 每千
 * 超首档的长上下文分档价未建模（本应用单轮 token 极少越档；越档属低估，可接受）。
 */
const EXACT_PRICING: Record<string, TokenPrice> = {
	'qwen-flash': { inputPerK: 0.00015, outputPerK: 0.0015 },
	'qwen-turbo': { inputPerK: 0.0003, outputPerK: 0.0006 },
	'qwen-plus': { inputPerK: 0.0008, outputPerK: 0.002 },
	'qwen-max': { inputPerK: 0.0024, outputPerK: 0.0096 },
	'qwen-long': { inputPerK: 0.0005, outputPerK: 0.002 },
	'qwen-vl-plus': { inputPerK: 0.0008, outputPerK: 0.002 },
	'qwen-vl-max': { inputPerK: 0.0016, outputPerK: 0.004 },
	'text-embedding-v4': { inputPerK: 0.0005, outputPerK: 0 },
};

/** 前缀条目（模型 id 以此开头即命中）：视觉/多模态家族的日期快照版兜底 */
const PREFIX_PRICING: Array<{ prefix: string; price: TokenPrice }> = [
	{ prefix: 'qwen-vl', price: { inputPerK: 0.0016, outputPerK: 0.004 } },
	{ prefix: 'qwen-omni', price: { inputPerK: 0.0018, outputPerK: 0.0069 } },
];

/** 按秒计价的模型（元/秒）：ASR 语音识别（阶段7 语音输入的实际成本口径） */
const SECOND_PRICING: Record<string, SecondPrice> = {
	'qwen3-asr-flash': { cnyPerSecond: 0.00022 },
};

/** 按秒计价的前缀兜底 */
const SECOND_PREFIX_PRICING: Array<{ prefix: string; price: SecondPrice }> = [
	{ prefix: 'paraformer', price: { cnyPerSecond: 0.00024 } },
	{ prefix: 'cosyvoice', price: { cnyPerSecond: 0.0008 } },
	{ prefix: 'qwen3-asr', price: { cnyPerSecond: 0.00022 } },
];

/** 未知模型的保守兜底价：取 qwen-max 档（白名单里最贵的一档），宁可高估不漏估 */
const FALLBACK_PRICE: TokenPrice = { inputPerK: 0.0024, outputPerK: 0.0096 };

/** 兜底价挂名：UI 上明确告诉用户"按最贵档估的" */
const FALLBACK_MODEL = 'qwen-max（兜底档）';

/**
 * 调用方没给模型 id 时的假定档：本项目 Agent 循环默认走文本白名单首档 qwen-flash
 * （AGENT_LOOP_MODEL 未配置时 = AI_TEXT_MODELS[0]）。仍标 estimated，因为服务端没回传模型名。
 */
const ASSUMED_CHAT_MODEL = 'qwen-flash';

/** 金额保留位数：与后端账本口径一致，避免浮点尾差在累加时放大 */
const MONEY_DECIMALS = 9;

/** 剥掉日期快照/latest 后缀：qwen-plus-2025-07-28 / qwen-plus-latest → qwen-plus */
function normalizeModelId(model: string): string {
	return model
		.trim()
		.toLowerCase()
		.replace(/-\d{4}-\d{2}-\d{2}$/, '')
		.replace(/-latest$/, '');
}

function roundMoney(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Number(value.toFixed(MONEY_DECIMALS));
}

function toCount(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 查单价：精确名 → 前缀 → 保守兜底（estimated=true）。
 * 不传 model 时按 ASSUMED_CHAT_MODEL 计，同样标 estimated（服务端未回传模型名）。
 */
export function resolvePrice(model?: string): {
	price: TokenPrice;
	model: string;
	estimated: boolean;
} {
	const raw =
		typeof model === 'string' && model.trim() !== '' ? model.trim() : ASSUMED_CHAT_MODEL;
	const assumed = typeof model !== 'string' || model.trim() === '';
	const id = normalizeModelId(raw);

	const exact = EXACT_PRICING[id];
	if (exact) return { price: exact, model: id, estimated: assumed };

	for (const entry of PREFIX_PRICING) {
		if (id.startsWith(entry.prefix)) return { price: entry.price, model: id, estimated: true };
	}
	// 日期快照版精确名（未剥干净的变体）：前缀匹配任一已知模型 id
	for (const known of Object.keys(EXACT_PRICING)) {
		if (id.startsWith(known))
			return { price: EXACT_PRICING[known], model: id, estimated: true };
	}

	return { price: FALLBACK_PRICE, model: FALLBACK_MODEL, estimated: true };
}

/**
 * 按 token 数换算费用。算式（元）：
 *   inputCny  = tokensIn  / 1000 × inputPerK
 *   outputCny = tokensOut / 1000 × outputPerK
 *   cny       = inputCny + outputCny
 */
export function estimateCost(tokensIn: number, tokensOut: number, model?: string): CostEstimate {
	const { price, model: usedModel, estimated } = resolvePrice(model);
	const tin = toCount(tokensIn);
	const tout = toCount(tokensOut);
	const inputCny = roundMoney((tin / 1000) * price.inputPerK);
	const outputCny = roundMoney((tout / 1000) * price.outputPerK);
	return {
		cny: roundMoney(inputCny + outputCny),
		inputCny,
		outputCny,
		tokensIn: tin,
		tokensOut: tout,
		model: usedModel,
		inputPerK: price.inputPerK,
		outputPerK: price.outputPerK,
		estimated,
	};
}

/** 语音识别费用（元）：秒数 × 每秒单价；未知模型走 paraformer 档兜底并标估算 */
export function estimateAudioCost(
	seconds: number,
	model = 'qwen3-asr-flash',
): { cny: number; estimated: boolean } {
	const sec = toCount(seconds);
	const id = normalizeModelId(model);
	const exact = SECOND_PRICING[id];
	if (exact) return { cny: roundMoney(sec * exact.cnyPerSecond), estimated: false };
	for (const entry of SECOND_PREFIX_PRICING) {
		if (id.startsWith(entry.prefix))
			return { cny: roundMoney(sec * entry.price.cnyPerSecond), estimated: true };
	}
	return { cny: roundMoney(sec * 0.0008), estimated: true };
}

/**
 * 金额显示：<¥0.0001 显示「¥<0.0001」（避免四舍五入成 ¥0.0000 骗人）；
 * ¥1 以内 4 位小数（本次对话通常是 0.00x 量级）；≥¥1 两位小数。
 */
export function formatCny(cny: number): string {
	if (!Number.isFinite(cny) || cny <= 0) return '¥0';
	if (cny < 0.0001) return '¥<0.0001';
	if (cny < 1) return `¥${cny.toFixed(4)}`;
	return `¥${cny.toFixed(2)}`;
}

/** token 数显示：≥1M 用 M、≥1k 用 k（如 ↑1.2k ↓0.3k），其余原样整数 */
export function formatTokens(count: number): string {
	const n = toCount(count);
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return String(Math.round(n));
}

/** 分模型累计估算；历史未知部分单独兜底，绝不套用末轮模型。 */
export function estimateSessionCost(usage: {
	tokensIn: number;
	tokensOut: number;
	usageComplete?: boolean;
	byModel?: Record<string, { prompt_tokens: number; completion_tokens: number }>;
}): CostEstimate {
	const parts = Object.entries(usage.byModel ?? {}).map(([model, part]) =>
		estimateCost(part.prompt_tokens, part.completion_tokens, model),
	);
	const knownIn = parts.reduce((n, p) => n + p.tokensIn, 0);
	const knownOut = parts.reduce((n, p) => n + p.tokensOut, 0);
	const unknownIn = Math.max(0, usage.tokensIn - knownIn);
	const unknownOut = Math.max(0, usage.tokensOut - knownOut);
	if (unknownIn || unknownOut) parts.push(estimateCost(unknownIn, unknownOut, 'unknown-history'));
	const inputCny = parts.reduce((n, p) => n + p.inputCny, 0);
	const outputCny = parts.reduce((n, p) => n + p.outputCny, 0);
	return {
		cny: inputCny + outputCny,
		inputCny,
		outputCny,
		tokensIn: usage.tokensIn,
		tokensOut: usage.tokensOut,
		model: usage.usageComplete === true ? '按实际模型分别计价' : '部分用量或模型未知',
		inputPerK: usage.tokensIn ? (inputCny * 1000) / usage.tokensIn : 0,
		outputPerK: usage.tokensOut ? (outputCny * 1000) / usage.tokensOut : 0,
		estimated: true,
	};
}
