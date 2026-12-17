import assert from 'node:assert/strict';
import test from 'node:test';
import { accumulateUsage } from '@todo/api-core';
import { estimateSessionCost } from '../src/utils/tokenBudget.js';

test('mixed models retain their own prices across turns; old usage remains unknown', () => {
	const first = accumulateUsage(null, {
		prompt_tokens: 1000,
		completion_tokens: 1000,
		model: 'qwen-turbo',
		byModel: { 'qwen-turbo': { prompt_tokens: 1000, completion_tokens: 1000 } },
		usageComplete: true,
	});
	const both = accumulateUsage(first, {
		prompt_tokens: 1000,
		completion_tokens: 1000,
		model: 'qwen-plus',
		byModel: { 'qwen-plus': { prompt_tokens: 1000, completion_tokens: 1000 } },
		usageComplete: true,
	});
	assert.equal(both.tokensIn, 2000);
	assert.ok(Math.abs(estimateSessionCost(both).cny - 0.0037) < 1e-9);
	const old = accumulateUsage(
		{ tokensIn: 1000, tokensOut: 1000 },
		{
			prompt_tokens: 1,
			completion_tokens: 1,
			model: 'qwen-plus',
			byModel: { 'qwen-plus': { prompt_tokens: 1, completion_tokens: 1 } },
			usageComplete: true,
		},
	);
	assert.equal(old.usageComplete, false);
	assert.equal(old.byModel?.['qwen-plus'].prompt_tokens, 1);
	assert.equal(estimateSessionCost(old).estimated, true);
});
