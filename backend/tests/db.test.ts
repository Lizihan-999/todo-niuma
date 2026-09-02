import test from 'node:test';
import assert from 'node:assert/strict';
import { isRetryable } from '../src/db.js';

test('isRetryable：23xxx 完整性约束不可重试', () => {
	assert.equal(isRetryable({ code: '23505' }), false); // unique_violation
	assert.equal(isRetryable({ code: '23503' }), false); // fk_violation
	assert.equal(isRetryable({ code: '23514' }), false); // check_violation
});

test('isRetryable：Neon 偶发误报 22P02/42P01 仍可重试', () => {
	assert.equal(isRetryable({ code: '22P02' }), true);
	assert.equal(isRetryable({ code: '42P01' }), true);
});

test('isRetryable：连接类/串行化/网络层错误可重试', () => {
	assert.equal(isRetryable({ code: '08006' }), true); // connection_failure
	assert.equal(isRetryable({ code: '57P01' }), true); // admin_shutdown
	assert.equal(isRetryable({ code: '40001' }), true); // serialization_failure
	assert.equal(isRetryable({ code: 'ETIMEDOUT' }), true);
	assert.equal(isRetryable({ code: 'ECONNRESET' }), true);
});

test('isRetryable：未知错误（无 code / 非对象）默认可重试', () => {
	assert.equal(isRetryable(new Error('boom')), true);
	assert.equal(isRetryable({}), true);
	assert.equal(isRetryable('plain string'), true);
	assert.equal(isRetryable(null), true);
	assert.equal(isRetryable(undefined), true);
});
