import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createAuthRouter } from '../src/routes/auth.js';
import { JsonRepo } from '../src/repo.js';

test('optional empty config starts; production JWT validation remains enforced', () => {
	const run = (extra: Record<string, string>) =>
		spawnSync(
			process.execPath,
			[
				'--import',
				'tsx',
				'--input-type=module',
				'-e',
				`await import(${JSON.stringify(new URL('../src/env.ts', import.meta.url).href)})`,
			],
			{ env: { ...process.env, ...extra }, encoding: 'utf8' },
		);
	assert.equal(
		run({
			WX_APPID: '',
			WX_SECRET: '',
			DASHSCOPE_API_KEY: '',
			AI_KEY_ENCRYPTION_SECRET: '',
			PORT: '',
			REPO_MODE: '',
		}).status,
		0,
	);
	for (const JWT_SECRET of ['', 'short'])
		assert.notEqual(run({ NODE_ENV: 'production', JWT_SECRET }).status, 0);
	assert.notEqual(run({ REPO_MODE: 'typo' }).status, 0);
});

test('password auth supports explicit bearer mode and preserves cookie-only Web responses', async () => {
	const app = express();
	app.use(express.json(), cookieParser());
	app.use('/api/auth', createAuthRouter(new JsonRepo()));
	const server = app.listen(0, '127.0.0.1');
	await new Promise<void>((r) => server.once('listening', r));
	try {
		const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
		const credentials = { username: `review-${Date.now()}`, password: 'offline-test-password' };
		for (const endpoint of ['register', 'login']) {
			const response = await fetch(`${base}/api/auth/${endpoint}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'X-Auth-Mode': 'bearer' },
				body: JSON.stringify(credentials),
			});
			assert.ok(response.ok);
			const data = (await response.json()) as { token: string };
			assert.equal(typeof data.token, 'string');
			const me = await fetch(`${base}/api/auth/me`, {
				headers: { Authorization: `Bearer ${data.token}` },
			});
			assert.equal(me.status, 200);
			assert.equal(
				(
					await fetch(`${base}/api/auth/me`, {
						headers: { Authorization: `Bearer ${data.token}bad` },
					})
				).status,
				401,
			);
		}
		const web = await fetch(`${base}/api/auth/login`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(credentials),
		});
		assert.ok(web.headers.get('set-cookie')?.includes('HttpOnly'));
		assert.equal('token' in ((await web.json()) as object), false);
		assert.equal(
			(
				await fetch(`${base}/api/auth/me`, {
					headers: { Cookie: web.headers.get('set-cookie')!.split(';')[0] },
				})
			).status,
			200,
		);
		const invalid = await fetch(`${base}/api/auth/login`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'X-Auth-Mode': 'bearer' },
			body: JSON.stringify({ ...credentials, password: 'incorrect' }),
		});
		assert.equal(invalid.status, 401);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((r) => server.close(() => r()));
	}
});
