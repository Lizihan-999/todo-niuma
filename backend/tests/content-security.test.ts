import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { JsonRepo } from '../src/repo.js';
import { KbRepo } from '../src/kb-repo.js';
import { env } from '../src/env.js';
import { assertContentAllowed } from '../src/middleware/content-security.js';
import type { Request } from 'express';

test('skipped checks preserve existing policy and an outage cannot hide a later blocked item', async () => {
	const req = { userId: 'offline' } as unknown as Request;
	let count = 0;
	const deps = {
		enabled: () => true,
		getOpenid: async () => 'openid',
		check: async () => {
			count++;
			return { pass: false };
		},
	};
	await assertContentAllowed(req, ['text'], { ...deps, enabled: () => false });
	await assertContentAllowed(req, ['text'], { ...deps, getOpenid: async () => null });
	await assertContentAllowed(req, ['  '], deps);
	assert.equal(count, 0);
	await assert.rejects(
		assertContentAllowed(req, ['first', 'second'], {
			...deps,
			check: async (text) => {
				if (text === 'first') throw new Error('offline outage');
				return { pass: false };
			},
		}),
		{ code: 'CONTENT_BLOCKED' },
	);
});

test('actual chat, task/KB batches and extracted upload text are checked before writes', async () => {
	const seen: string[] = [];
	const app = createApp(new JsonRepo(), 'json', {
		enabled: () => true,
		getOpenid: async () => 'offline-openid',
		check: async (text) => {
			seen.push(text);
			return { pass: !text.includes('BLOCK') };
		},
	});
	const server = app.listen(0, '127.0.0.1');
	await new Promise<void>((resolve) => server.once('listening', resolve));
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const originalCount = KbRepo.prototype.count;
	const originalCreate = KbRepo.prototype.createBatch;
	const originalUrl = env.POSTGRES_URL_NON_POOLING;
	let writes = 0;
	try {
		const auth = await fetch(base + '/api/auth/register', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'X-Auth-Mode': 'bearer' },
			body: JSON.stringify({ username: 'security-test', password: 'offline-password' }),
		});
		assert.equal(auth.status, 201);
		const { token } = (await auth.json()) as { token: string };
		const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
		for (const [path, body] of [
			['/api/chat/send', { message: 'BLOCK' }],
			['/api/tasks', { title: 'BLOCK' }],
			['/api/tasks/batch', { tasks: [{ title: 'safe' }, { title: 'BLOCK' }] }],
			['/api/kb/items', { content: 'BLOCK' }],
			['/api/kb/items/batch', { items: [{ content: 'safe' }, { content: 'BLOCK' }] }],
		] as const) {
			const response = await fetch(base + path, {
				method: 'POST',
				headers,
				body: JSON.stringify(body),
			});
			assert.equal(response.status, 400, path);
			assert.equal(
				((await response.json()) as { code: string }).code,
				'CONTENT_BLOCKED',
				path,
			);
		}
		assert.deepEqual(await (await fetch(base + '/api/tasks', { headers })).json(), []);
		const safe = await fetch(base + '/api/tasks', {
			method: 'POST',
			headers,
			body: JSON.stringify({ title: 'safe task' }),
		});
		assert.equal(safe.status, 201);
		const task = (await safe.json()) as { id: string };
		const update = await fetch(base + '/api/tasks/' + task.id, {
			method: 'PATCH',
			headers,
			body: JSON.stringify({ description: 'BLOCK' }),
		});
		assert.equal(update.status, 400);
		// Fake only the cloud gate and read-only quota check; no real database or model calls.
		env.POSTGRES_URL_NON_POOLING = 'postgres://unused.invalid/offline';
		KbRepo.prototype.count = async () => 0;
		KbRepo.prototype.createBatch = async () => {
			writes++;
			throw new Error('must not write');
		};
		const form = new FormData();
		form.append(
			'file',
			new Blob(['safe '.repeat(500) + 'BLOCK'], { type: 'text/plain' }),
			'sample.txt',
		);
		const upload = await fetch(base + '/api/kb/upload', {
			method: 'POST',
			headers: { Authorization: headers.Authorization },
			body: form,
		});
		assert.equal(upload.status, 400);
		assert.equal(((await upload.json()) as { code: string }).code, 'CONTENT_BLOCKED');
		assert.equal(writes, 0);
		assert.ok(seen.some((text) => text.includes('BLOCK') && text.length > 100));
		assert.ok(seen.every((text) => Array.from(text).length <= 2000));
	} finally {
		env.POSTGRES_URL_NON_POOLING = originalUrl;
		KbRepo.prototype.count = originalCount;
		KbRepo.prototype.createBatch = originalCreate;
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});
