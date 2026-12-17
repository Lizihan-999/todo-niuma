import test from 'node:test';
import assert from 'node:assert/strict';

// 未覆盖的纯函数 util：tokenBudget 的显示与计价（backend 已覆盖 safeSlice/kbBadge，此处不重复）。
import {
	formatCny,
	formatTokens,
	estimateCost,
	estimateAudioCost,
} from '../src/utils/tokenBudget.js';

/* ============ formatCny ============ */

test('formatCny: 非正数/非有限值 → ¥0', () => {
	assert.equal(formatCny(0), '¥0');
	assert.equal(formatCny(-1), '¥0');
	assert.equal(formatCny(Number.NaN), '¥0');
	assert.equal(formatCny(Number.POSITIVE_INFINITY), '¥0');
});

test('formatCny: 极小额 → ¥<0.0001（不四舍五入成 0 骗人）', () => {
	assert.equal(formatCny(0.00005), '¥<0.0001');
	assert.equal(formatCny(0.00009999), '¥<0.0001');
});

test('formatCny: 1 元以内 4 位小数，1 元及以上两位小数', () => {
	assert.equal(formatCny(0.5), '¥0.5000');
	assert.equal(formatCny(0.0028), '¥0.0028');
	assert.equal(formatCny(0.99999), '¥1.0000');
	assert.equal(formatCny(1.5), '¥1.50');
	assert.equal(formatCny(12.345), '¥12.35');
});

/* ============ formatTokens ============ */

test('formatTokens: 非正数 → 0', () => {
	assert.equal(formatTokens(0), '0');
	assert.equal(formatTokens(-5), '0');
	assert.equal(formatTokens(Number.NaN), '0');
});

test('formatTokens: 千以下原样整数，千以上用 k，百万以上用 M', () => {
	assert.equal(formatTokens(999), '999');
	assert.equal(formatTokens(1000), '1.0k');
	assert.equal(formatTokens(1500), '1.5k');
	assert.equal(formatTokens(999999), '1000.0k');
	assert.equal(formatTokens(1000000), '1.0M');
	assert.equal(formatTokens(1500000), '1.5M');
});

/* ============ estimateCost ============ */

test('estimateCost: 已知模型精确计价，estimated=false', () => {
	const e = estimateCost(1000, 1000, 'qwen-plus');
	assert.equal(e.model, 'qwen-plus');
	assert.equal(e.estimated, false);
	assert.equal(e.inputCny, 0.0008);
	assert.equal(e.outputCny, 0.002);
	assert.equal(e.cny, 0.0028);
	assert.equal(e.tokensIn, 1000);
	assert.equal(e.tokensOut, 1000);
});

test('estimateCost: 日期快照后缀被归一 → 命中精确价且 estimated=false', () => {
	const a = estimateCost(1000, 0, 'qwen-plus-2025-07-28');
	assert.equal(a.model, 'qwen-plus'); // normalizeModelId 剥掉日期后缀
	assert.equal(a.inputPerK, 0.0008);
	assert.equal(a.estimated, false);
});

test('estimateCost: 无法剥净的变体走 startsWith 兜底 → 保留原 id 且标估算', () => {
	const b = estimateCost(1000, 0, 'qwen-plus-custom');
	assert.equal(b.model, 'qwen-plus-custom'); // 精确键未命中，前缀匹配已知 id
	assert.equal(b.inputPerK, 0.0008);
	assert.equal(b.estimated, true);
});

test('estimateCost: 未传模型 → 按假定档 qwen-flash 计且标估算', () => {
	const e = estimateCost(1000, 1000);
	assert.equal(e.model, 'qwen-flash');
	assert.equal(e.estimated, true);
	assert.equal(e.inputCny, 0.00015);
	assert.equal(e.outputCny, 0.0015);
	assert.equal(e.cny, 0.00165);
});

test('estimateCost: 未知模型 → 保守兜底 qwen-max 档且标估算', () => {
	const e = estimateCost(1000, 1000, 'unknown-model-x');
	assert.equal(e.model, 'qwen-max（兜底档）');
	assert.equal(e.estimated, true);
	assert.equal(e.inputCny, 0.0024);
	assert.equal(e.outputCny, 0.0096);
	assert.equal(e.cny, 0.012);
});

test('estimateCost: 负数/非法 token 数按 0 计', () => {
	const e = estimateCost(-100, Number.NaN, 'qwen-plus');
	assert.equal(e.tokensIn, 0);
	assert.equal(e.tokensOut, 0);
	assert.equal(e.cny, 0);
});

/* ============ estimateAudioCost（按秒计价，独立于 token 档） ============ */

test('estimateAudioCost: 默认模型 qwen3-asr-flash 命中精确档 → estimated=false', () => {
	// 未传 model 时用默认 'qwen3-asr-flash'（SECOND_PRICING 精确命中），60s × ¥0.00022/s = ¥0.0132
	const e = estimateAudioCost(60);
	assert.equal(e.cny, 0.0132);
	assert.equal(e.estimated, false);
});

test('estimateAudioCost: 显式精确档 + 大小写/-latest 归一后仍命中精确档', () => {
	assert.deepEqual(estimateAudioCost(60, 'qwen3-asr-flash'), { cny: 0.0132, estimated: false });
	// normalizeModelId：小写化 + 剥 -latest → 'qwen3-asr-flash'，仍走精确档
	assert.deepEqual(estimateAudioCost(60, 'Qwen3-ASR-Flash-Latest'), {
		cny: 0.0132,
		estimated: false,
	});
});

test('estimateAudioCost: paraformer 前缀档 → 0.00024/s 且 estimated=true', () => {
	const e = estimateAudioCost(60, 'paraformer-realtime-v2');
	assert.equal(e.cny, 0.0144); // 60 × 0.00024
	assert.equal(e.estimated, true);
});

test('estimateAudioCost: qwen3-asr（无 -flash）未命中精确档 → 前缀档同价但 estimated=true', () => {
	const e = estimateAudioCost(60, 'qwen3-asr');
	assert.equal(e.cny, 0.0132); // 前缀 'qwen3-asr' 单价与精确档一致 0.00022/s
	assert.equal(e.estimated, true); // 但精确档未命中，故标估算
});

test('estimateAudioCost: cosyvoice 前缀档 → 0.0008/s 且 estimated=true', () => {
	const e = estimateAudioCost(60, 'cosyvoice-v1');
	assert.equal(e.cny, 0.048); // 60 × 0.0008
	assert.equal(e.estimated, true);
});

test('estimateAudioCost: 未知模型走兜底 0.0008/s 且 estimated=true', () => {
	const e = estimateAudioCost(60, 'whisper-large-v3');
	assert.equal(e.cny, 0.048); // 兜底档 sec × 0.0008
	assert.equal(e.estimated, true);
});

test('estimateAudioCost: 非正数/NaN/Infinity 秒数一律按 0 计', () => {
	assert.deepEqual(estimateAudioCost(0), { cny: 0, estimated: false }); // 默认精确档，sec=0
	assert.deepEqual(estimateAudioCost(-10, 'paraformer-v2'), { cny: 0, estimated: true });
	assert.deepEqual(estimateAudioCost(Number.NaN), { cny: 0, estimated: false });
	assert.deepEqual(estimateAudioCost(Number.POSITIVE_INFINITY), { cny: 0, estimated: false });
});
