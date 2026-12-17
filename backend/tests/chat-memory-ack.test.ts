import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentResult } from '../src/agent/loop.js';
import { asksToSaveMemory, verifiedMemoryReply } from '../src/chat/memory-ack.js';
import { ChatService } from '../src/chat/service.js';
import type { MessageInput } from '../src/chat-repo.js';
import type { TodoRepo } from '../src/repo.js';

test('explicit memory request never streams or persists an unverified acknowledgement', async () => {
	const originalFetch = globalThis.fetch;
	const originalFlag = process.env.AI_AGENT;
	process.env.AI_AGENT = 'off';
	globalThis.fetch = async () =>
		new Response('data: {"choices":[{"delta":{"content":"已记住了"}}]}\n\ndata: [DONE]\n\n', {
			headers: { 'content-type': 'text/event-stream' },
		});
	const service = new ChatService({} as TodoRepo);
	let saved: MessageInput[] = [];
	service.chatRepo.addMessages = async (_sessionId, rows) => {
		saved = rows;
		return [];
	};
	service.chatRepo.touchSession = async () => true;
	const deltas: string[] = [];
	try {
		const result = await service.execute({
			prepared: {
				session: {
					id: 'session',
					title: null,
					summary: null,
					msgCount: 1,
					lastActiveAt: '',
				},
				userMessage: '请记住我喜欢喝茶',
				apiKey: 'offline',
				prevCount: 2,
				messages: [{ role: 'user', content: '请记住我喜欢喝茶' }],
			},
			userId: 'user',
			signal: new AbortController().signal,
			onDelta: (delta) => deltas.push(delta),
		});
		assert.match(result.reply, /没有保存成功/);
		assert.deepEqual(deltas, [result.reply]);
		assert.equal(saved.at(-1)?.content, result.reply);
	} finally {
		globalThis.fetch = originalFetch;
		if (originalFlag === undefined) delete process.env.AI_AGENT;
		else process.env.AI_AGENT = originalFlag;
	}
});

test('only a successful write_memory trace permits a save acknowledgement', () => {
	assert.equal(asksToSaveMemory('请记住这个偏好'), true);
	assert.equal(asksToSaveMemory('你还记得我的偏好吗'), false);
	const base: AgentResult = {
		reply: '已记住',
		toolTrace: [],
		usageSum: { byModel: {}, usageComplete: true, prompt_tokens: 0, completion_tokens: 0 },
		finalModel: 'test',
	};
	assert.match(verifiedMemoryReply(base).reply, /没有保存成功/);
	assert.match(
		verifiedMemoryReply({
			...base,
			toolTrace: [{ name: 'write_memory', args: {}, ok: false, brief: '失败' }],
		}).reply,
		/没有保存成功/,
	);
	assert.equal(
		verifiedMemoryReply({
			...base,
			toolTrace: [{ name: 'write_memory', args: {}, ok: true, brief: '已写入' }],
		}).reply,
		'已记住',
	);
});
