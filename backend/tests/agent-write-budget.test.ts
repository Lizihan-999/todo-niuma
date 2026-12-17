import assert from 'node:assert/strict';
import test from 'node:test';
import { AGENT_TOOLS, type AgentToolContext } from '../src/agent/tools.js';
import { WriteBudget } from '../src/agent/write-budget.js';
import type { MemoryRepo } from '../src/memory-repo.js';
import type { TodoRepo } from '../src/repo.js';

const writeMemory = AGENT_TOOLS.find((tool) => tool.name === 'write_memory');
assert.ok(writeMemory);
const args = (content: string) => ({ kind: 'fact', content });

test('parallel memory embeddings reserve the write budget before network I/O', async () => {
	const originalFetch = globalThis.fetch;
	let embeddingsStarted = 0;
	const pending: Array<() => void> = [];
	const saved: string[] = [];
	globalThis.fetch = async () => {
		embeddingsStarted += 1;
		await new Promise<void>((resolve) => pending.push(resolve));
		return new Response(
			JSON.stringify({ data: [{ index: 0, embedding: Array(1024).fill(0.1) }] }),
		);
	};
	const context: AgentToolContext = {
		userId: 'user',
		apiKey: 'offline',
		repo: {} as TodoRepo,
		memoryRepo: {
			create: async (_userId: string, input: { content: string }) => {
				saved.push(input.content);
				return { duplicate: false, memory: { id: input.content } };
			},
		} as unknown as MemoryRepo,
		writeBudget: new WriteBudget(2),
	};
	try {
		const first = writeMemory.run(args('甲'), context);
		const second = writeMemory.run(args('乙'), context);
		const third = await writeMemory.run(args('丙'), context);
		assert.equal(third.ok, false);
		assert.equal(embeddingsStarted, 2);
		assert.equal(context.writeBudget.used, 2);
		for (const release of pending) release();
		assert.deepEqual(
			(await Promise.all([first, second])).map((result) => result.ok),
			[true, true],
		);
		assert.deepEqual(saved, ['甲', '乙']);
	} finally {
		for (const release of pending) release();
		globalThis.fetch = originalFetch;
	}
});

test('failed memory persistence releases its reservation and never returns success', async () => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () =>
		new Response(JSON.stringify({ data: [{ index: 0, embedding: Array(1024).fill(0.1) }] }));
	let fail = true;
	const context: AgentToolContext = {
		userId: 'user',
		apiKey: 'offline',
		repo: {} as TodoRepo,
		memoryRepo: {
			create: async () => {
				if (fail) throw new Error('database unavailable');
				return { duplicate: false, memory: { id: 'saved' } };
			},
		} as unknown as MemoryRepo,
		writeBudget: new WriteBudget(1),
	};
	try {
		await assert.rejects(writeMemory.run(args('甲'), context), /database unavailable/);
		assert.equal(context.writeBudget.used, 0);
		fail = false;
		assert.equal((await writeMemory.run(args('甲'), context)).ok, true);
		assert.equal(context.writeBudget.used, 1);
	} finally {
		globalThis.fetch = originalFetch;
	}
});
