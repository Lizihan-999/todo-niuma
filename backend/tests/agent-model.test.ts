import assert from 'node:assert/strict';
import test from 'node:test';
import { runAgent } from '../src/agent/loop.js';
import type { TodoRepo } from '../src/repo.js';
import { aggregateUsage } from '../src/chat-repo.js';

test('degraded and streamed replies keep model attribution; missing usage is incomplete', async () => {
	delete process.env.AI_AGENT;
	const original = globalThis.fetch;
	const models: string[] = [];
	const deps = {
		apiKey: 'offline',
		userId: 'u',
		repo: {} as TodoRepo,
		model: 'qwen-plus',
		messages: [{ role: 'user' as const, content: '你好' }],
	};
	globalThis.fetch = async (_url, init) => {
		const body = JSON.parse(init!.body as string);
		models.push(body.model);
		if (body.tools) return new Response('bad request', { status: 400 });
		if (body.stream)
			return new Response(
				'data: {"choices":[{"delta":{"content":"streamed"}}]}\n\ndata: [DONE]\n\n',
				{ headers: { 'content-type': 'text/event-stream' } },
			);
		return new Response(
			JSON.stringify({
				choices: [{ message: { content: 'degraded' } }],
				usage: { prompt_tokens: 3, completion_tokens: 1 },
			}),
		);
	};
	try {
		const degraded = await runAgent(deps);
		assert.equal(degraded.finalModel, 'qwen-plus');
		assert.equal(degraded.usageSum.byModel['qwen-plus'].prompt_tokens, 3);
		assert.ok(degraded.reply.includes('degraded'));
		process.env.AI_AGENT = 'off';
		let streamed = '';
		const result = await runAgent({
			...deps,
			onDelta: (delta) => {
				streamed += delta;
			},
		});
		assert.equal(streamed, 'streamed');
		assert.equal(result.finalModel, 'qwen-plus');
		assert.equal(result.usageSum.usageComplete, false);
		assert.ok(models.every((model) => model === 'qwen-plus'));
	} finally {
		globalThis.fetch = original;
		delete process.env.AI_AGENT;
	}
});

test('selected model is used on early convergence, with actual per-model usage', async () => {
	process.env.AI_TEXT_MODELS = 'qwen-turbo,qwen-plus';
	process.env.AI_TEXT_MODEL = 'qwen-plus';
	process.env.AGENT_LOOP_MODEL = 'qwen-turbo';
	delete process.env.AI_AGENT;
	const original = globalThis.fetch;
	const models: string[] = [];
	globalThis.fetch = async (_url, init) => {
		models.push(JSON.parse(init!.body as string).model);
		return new Response(
			JSON.stringify({
				choices: [{ message: { content: 'answer' } }],
				usage: { prompt_tokens: 10, completion_tokens: 2 },
			}),
		);
	};
	try {
		const result = await runAgent({
			apiKey: 'offline',
			userId: 'test',
			repo: {} as TodoRepo,
			model: 'qwen-plus',
			messages: [{ role: 'user', content: '你好' }],
		});
		assert.deepEqual(models, ['qwen-plus']);
		assert.equal(result.finalModel, 'qwen-plus');
		assert.deepEqual(
			{ ...result.usageSum.byModel },
			{ 'qwen-plus': { prompt_tokens: 10, completion_tokens: 2 } },
		);
		models.length = 0;
		const implicit = await runAgent({
			apiKey: 'offline',
			userId: 'test',
			repo: {} as TodoRepo,
			messages: [{ role: 'user', content: '你好' }],
		});
		assert.equal(implicit.finalModel, 'qwen-turbo');
	} finally {
		globalThis.fetch = original;
	}
});

test('tool rounds, forced final, compensation and off mode report actual models', async () => {
	process.env.AI_TEXT_MODELS = 'qwen-turbo,qwen-plus';
	process.env.AI_TEXT_MODEL = 'qwen-plus';
	process.env.AGENT_LOOP_MODEL = 'qwen-turbo';
	delete process.env.AI_AGENT;
	const original = globalThis.fetch;
	let calls: Array<{ model: string; tools?: unknown[]; stream?: boolean }> = [];
	globalThis.fetch = async (_url, init) => {
		const body = JSON.parse(init!.body as string);
		calls.push(body);
		return new Response(
			JSON.stringify({
				choices: [
					{
						message:
							body.tools && calls.length <= 3
								? {
										content: '',
										tool_calls: [
											{
												id: String(calls.length),
												type: 'function',
												function: { name: 'unknown_tool', arguments: '{}' },
											},
										],
									}
								: { content: 'final' },
					},
				],
				usage: { prompt_tokens: 10, completion_tokens: 2 },
			}),
		);
	};
	const deps = {
		apiKey: 'offline',
		userId: 'test',
		repo: {} as TodoRepo,
		messages: [{ role: 'user' as const, content: '你好' }],
	};
	try {
		const mixed = await runAgent(deps);
		assert.deepEqual(
			calls.map((c) => c.model),
			['qwen-turbo', 'qwen-turbo', 'qwen-turbo', 'qwen-plus'],
		);
		assert.equal(mixed.finalModel, 'qwen-plus');
		assert.equal(mixed.usageSum.byModel['qwen-turbo'].prompt_tokens, 30);
		assert.equal(mixed.usageSum.byModel['qwen-plus'].prompt_tokens, 10);
		calls = [];
		await runAgent({ ...deps, model: 'qwen-plus' });
		assert.ok(calls.every((c) => c.model === 'qwen-plus'));
		calls = [];
		const compensated = await runAgent({
			...deps,
			messages: [{ role: 'user', content: '请记住我喜欢茶' }],
		});
		assert.equal(calls.length, 5);
		assert.equal(compensated.finalModel, 'qwen-plus');
		assert.equal(compensated.usageSum.byModel['qwen-turbo'].prompt_tokens, 40);
		process.env.AI_AGENT = 'off';
		calls = [];
		const off = await runAgent({ ...deps, model: 'qwen-plus' });
		assert.equal(calls.length, 1);
		assert.equal(off.finalModel, 'qwen-plus');
		const stored = aggregateUsage([
			{ tokens_in: 40, tokens_out: 8, usage_details: mixed.usageSum },
			{ tokens_in: 10, tokens_out: 2, usage_details: off.usageSum },
		]);
		assert.equal(stored.tokensIn, 50);
		assert.equal(stored.byModel['qwen-plus'].prompt_tokens, 20);
		assert.equal(stored.usageComplete, true);
		assert.equal(aggregateUsage([{ tokens_in: 5, tokens_out: 2 }]).usageComplete, false);
	} finally {
		globalThis.fetch = original;
		delete process.env.AI_AGENT;
	}
});
