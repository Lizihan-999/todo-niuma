/**
 * token 牌价表与费用换算（纯静态模块，零依赖）。
 * 单价口径：人民币元 / 每 1000 token。
 */

export interface TokenPrice {
  inputPerK: number;
  outputPerK: number;
}

export interface SecondPrice {
  cnyPerSecond: number;
}

export interface CostEstimate {
  cny: number;
  inputCny: number;
  outputCny: number;
  tokensIn: number;
  tokensOut: number;
  model: string;
  inputPerK: number;
  outputPerK: number;
  estimated: boolean;
}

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

const PREFIX_PRICING: Array<{ prefix: string; price: TokenPrice }> = [
  { prefix: 'qwen-vl', price: { inputPerK: 0.0016, outputPerK: 0.004 } },
  { prefix: 'qwen-omni', price: { inputPerK: 0.0018, outputPerK: 0.0069 } },
];

const SECOND_PRICING: Record<string, SecondPrice> = {
  'qwen3-asr-flash': { cnyPerSecond: 0.00022 },
};

const SECOND_PREFIX_PRICING: Array<{ prefix: string; price: SecondPrice }> = [
  { prefix: 'paraformer', price: { cnyPerSecond: 0.00024 } },
  { prefix: 'cosyvoice', price: { cnyPerSecond: 0.0008 } },
  { prefix: 'qwen3-asr', price: { cnyPerSecond: 0.00022 } },
];

const FALLBACK_PRICE: TokenPrice = { inputPerK: 0.0024, outputPerK: 0.0096 };
const FALLBACK_MODEL = 'qwen-max（兜底档）';
const ASSUMED_CHAT_MODEL = 'qwen-flash';
const MONEY_DECIMALS = 9;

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

export function resolvePrice(model?: string): { price: TokenPrice; model: string; estimated: boolean } {
  const raw = typeof model === 'string' && model.trim() !== '' ? model.trim() : ASSUMED_CHAT_MODEL;
  const assumed = typeof model !== 'string' || model.trim() === '';
  const id = normalizeModelId(raw);

  const exact = EXACT_PRICING[id];
  if (exact) return { price: exact, model: id, estimated: assumed };

  for (const entry of PREFIX_PRICING) {
    if (id.startsWith(entry.prefix)) return { price: entry.price, model: id, estimated: true };
  }
  for (const known of Object.keys(EXACT_PRICING)) {
    if (id.startsWith(known)) return { price: EXACT_PRICING[known], model: id, estimated: true };
  }

  return { price: FALLBACK_PRICE, model: FALLBACK_MODEL, estimated: true };
}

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

export function estimateAudioCost(seconds: number, model = 'qwen3-asr-flash'): { cny: number; estimated: boolean } {
  const sec = toCount(seconds);
  const id = normalizeModelId(model);
  const exact = SECOND_PRICING[id];
  if (exact) return { cny: roundMoney(sec * exact.cnyPerSecond), estimated: false };
  for (const entry of SECOND_PREFIX_PRICING) {
    if (id.startsWith(entry.prefix)) return { cny: roundMoney(sec * entry.price.cnyPerSecond), estimated: true };
  }
  return { cny: roundMoney(sec * 0.0008), estimated: true };
}

export function formatCny(cny: number): string {
  if (!Number.isFinite(cny) || cny <= 0) return '¥0';
  if (cny < 0.0001) return '¥<0.0001';
  if (cny < 1) return `¥${cny.toFixed(4)}`;
  return `¥${cny.toFixed(2)}`;
}

export function formatTokens(count: number): string {
  const n = toCount(count);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

/** 分模型累计估算；历史未知部分单独兜底，绝不套用末轮模型。 */
export function estimateSessionCost(usage: {
  tokensIn: number; tokensOut: number; usageComplete?: boolean;
  byModel?: Record<string, { prompt_tokens: number; completion_tokens: number }>;
}): CostEstimate {
  const parts = Object.entries(usage.byModel ?? {}).map(([model, part]) => estimateCost(part.prompt_tokens, part.completion_tokens, model));
  const knownIn = parts.reduce((n, p) => n + p.tokensIn, 0);
  const knownOut = parts.reduce((n, p) => n + p.tokensOut, 0);
  const unknownIn = Math.max(0, usage.tokensIn - knownIn);
  const unknownOut = Math.max(0, usage.tokensOut - knownOut);
  if (unknownIn || unknownOut) parts.push(estimateCost(unknownIn, unknownOut, 'unknown-history'));
  const inputCny = parts.reduce((n, p) => n + p.inputCny, 0);
  const outputCny = parts.reduce((n, p) => n + p.outputCny, 0);
  return {
    cny: inputCny + outputCny, inputCny, outputCny,
    tokensIn: usage.tokensIn, tokensOut: usage.tokensOut,
    model: usage.usageComplete === true ? '按实际模型分别计价' : '部分用量或模型未知',
    inputPerK: usage.tokensIn ? inputCny * 1000 / usage.tokensIn : 0,
    outputPerK: usage.tokensOut ? outputCny * 1000 / usage.tokensOut : 0,
    estimated: true,
  };
}
