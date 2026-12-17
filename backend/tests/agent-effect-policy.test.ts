import assert from 'node:assert/strict';
import test from 'node:test';
import { executeWithEffectPolicy } from '../src/agent/effect-policy.js';

test('reads share a batch while writes wait and never overlap', async () => {
	const started: string[] = [];
	const finished: string[] = [];
	const pending = new Map<string, () => void>();
	const release = (name: string): void => {
		const resolve = pending.get(name);
		assert.ok(resolve, `missing pending ${name}`);
		resolve();
	};
	const calls = [
		{ name: 'read-a', effect: 'read' },
		{ name: 'read-b', effect: 'read' },
		{ name: 'write-a', effect: 'write' },
		{ name: 'write-b', effect: 'write' },
		{ name: 'read-c', effect: 'read' },
	] as const;
	const execution = executeWithEffectPolicy(
		calls,
		(call) => call.effect,
		async (call) => {
			started.push(call.name);
			await new Promise<void>((resolve) => pending.set(call.name, resolve));
			finished.push(call.name);
			return call.name;
		},
	);
	await Promise.resolve();
	assert.deepEqual(started, ['read-a', 'read-b']);
	release('read-b');
	release('read-a');
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(started, ['read-a', 'read-b', 'write-a']);
	release('write-a');
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(started, ['read-a', 'read-b', 'write-a', 'write-b']);
	release('write-b');
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(started, ['read-a', 'read-b', 'write-a', 'write-b', 'read-c']);
	release('read-c');
	assert.deepEqual(
		await execution,
		calls.map((call) => call.name),
	);
	assert.deepEqual(finished.slice(2), ['write-a', 'write-b', 'read-c']);
});
