import test from 'node:test';
import assert from 'node:assert/strict';

// F2 前端纯逻辑离线单测：通过相对路径 import 前端源码（tsx 运行时无需路径别名，
// client.ts 对 @todo/shared 全是 `import type`，运行时被擦除，故不必解析别名）。
// 绝不 import .vue —— 只测导出的纯 TS 逻辑。
import { ApiError, isUnauthorizedError, authApi, taskApi } from '../src/api/client.js';

/** 极简 Response 替身：request<T>() 只读 status / ok / json() */
function fakeResponse(status: number, body: unknown, opts: { jsonThrows?: boolean } = {}) {
	return {
		status,
		ok: status >= 200 && status < 300,
		async json() {
			if (opts.jsonThrows) throw new Error('not json');
			return body;
		},
	};
}

/** 安装一次性 fetch mock，返回还原函数 */
function mockFetch(handler: (input: unknown, init?: unknown) => Promise<unknown>): () => void {
	const original = globalThis.fetch;
	globalThis.fetch = handler as unknown as typeof fetch;
	return () => {
		globalThis.fetch = original;
	};
}

/* ============ ApiError ============ */

test('ApiError: 携带 status / code / name，401 时 isUnauthorized 为真', () => {
	const e401 = new ApiError('登录失效', 401);
	assert.equal(e401.name, 'ApiError');
	assert.equal(e401.status, 401);
	assert.equal(e401.code, undefined);
	assert.equal(e401.isUnauthorized, true);
	assert.ok(e401 instanceof Error);

	const e402 = new ApiError('需要钥匙', 402, 'AI_KEY_REQUIRED');
	assert.equal(e402.status, 402);
	assert.equal(e402.code, 'AI_KEY_REQUIRED');
	assert.equal(e402.isUnauthorized, false);
});

test('ApiError: 非 401 一律 isUnauthorized 为假', () => {
	for (const status of [400, 403, 404, 500, 503]) {
		assert.equal(new ApiError('x', status).isUnauthorized, false, `status ${status}`);
	}
});

/* ============ isUnauthorizedError ============ */

test('isUnauthorizedError: 仅对 401 的 ApiError 为真', () => {
	assert.equal(isUnauthorizedError(new ApiError('x', 401)), true);
	assert.equal(isUnauthorizedError(new ApiError('x', 500)), false);
	assert.equal(isUnauthorizedError(new Error('401')), false); // 普通 Error 即便消息含 401 也不算
	assert.equal(isUnauthorizedError(null), false);
	assert.equal(isUnauthorizedError(undefined), false);
	assert.equal(isUnauthorizedError('401'), false);
	assert.equal(isUnauthorizedError({ status: 401 }), false);
});

/* ============ request<T>() 错误映射（经 authApi.login 触发，不吞异常） ============ */

test('request: 4xx 响应体 { error, code } 映射为 ApiError（透传文案与业务码）', async () => {
	const restore = mockFetch(async () =>
		fakeResponse(400, { error: '邮箱或密码不对', code: 'BAD_CREDENTIALS' }),
	);
	try {
		await assert.rejects(
			() => authApi.login({ username: 'a@b.c', password: 'x' }),
			(err: unknown) => {
				assert.ok(err instanceof ApiError);
				assert.equal(err.status, 400);
				assert.equal(err.message, '邮箱或密码不对');
				assert.equal(err.code, 'BAD_CREDENTIALS');
				assert.equal(err.isUnauthorized, false);
				return true;
			},
		);
	} finally {
		restore();
	}
});

test('request: 错误响应体非法/缺失时回落默认文案，不含 code', async () => {
	const restore = mockFetch(async () => fakeResponse(500, null, { jsonThrows: true }));
	try {
		await assert.rejects(
			() => authApi.login({ username: 'a@b.c', password: 'x' }),
			(err: unknown) => {
				assert.ok(err instanceof ApiError);
				assert.equal(err.status, 500);
				assert.equal(err.message, '请求翻车了（500）');
				assert.equal(err.code, undefined);
				return true;
			},
		);
	} finally {
		restore();
	}
});

/* ============ request<T>() 204 无响应体处理（经 taskApi.remove 触发） ============ */

test('request: 204 直接返回 undefined，不解析响应体', async () => {
	let jsonCalled = false;
	const restore = mockFetch(async () => ({
		status: 204,
		ok: true,
		async json() {
			jsonCalled = true;
			throw new Error('204 不应调用 json()');
		},
	}));
	try {
		const result = await taskApi.remove('task-1');
		assert.equal(result, undefined);
		assert.equal(jsonCalled, false);
	} finally {
		restore();
	}
});

/* ============ authApi.me(): 401 → null，成功 → user，其余错误照常抛 ============ */

test('authApi.me: 401 未登录吞成 null', async () => {
	const restore = mockFetch(async () => fakeResponse(401, { error: '未登录' }));
	try {
		assert.equal(await authApi.me(), null);
	} finally {
		restore();
	}
});

test('authApi.me: 200 返回解包后的 user', async () => {
	const user = { id: 'u1', username: 'alice' };
	const restore = mockFetch(async () => fakeResponse(200, { user }));
	try {
		assert.deepEqual(await authApi.me(), user);
	} finally {
		restore();
	}
});

test('authApi.me: 非 401 错误照常抛出（不误判为未登录）', async () => {
	const restore = mockFetch(async () => fakeResponse(503, { error: '服务不可用' }));
	try {
		await assert.rejects(
			() => authApi.me(),
			(err: unknown) => {
				assert.ok(err instanceof ApiError);
				assert.equal(err.status, 503);
				return true;
			},
		);
	} finally {
		restore();
	}
});
