import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeLike, likePattern } from '../src/sql-like.js';
import { todayBeijing, beijingNowParts } from '../src/beijing.js';

test('escapeLike 转义 % / _ / \\ 及混合串', () => {
	assert.equal(escapeLike('100%'), '100\\%');
	assert.equal(escapeLike('a_b'), 'a\\_b');
	assert.equal(escapeLike('c:\\d'), 'c:\\\\d');
	assert.equal(escapeLike('50%_off\\x'), '50\\%\\_off\\\\x');
	assert.equal(escapeLike('plain word'), 'plain word');
	assert.equal(escapeLike(''), '');
});

test('likePattern 包裹 %...% 且内部已转义', () => {
	assert.equal(likePattern('a%b'), '%a\\%b%');
	assert.equal(likePattern('_x_'), '%\\_x\\_%');
});

test('todayBeijing 跨零点：UTC 16:30 → 北京次日', () => {
	// 2026-03-01T16:30:00Z + 8h = 2026-03-02T00:30（北京）→ today=2026-03-02
	const ms = Date.parse('2026-03-01T16:30:00Z');
	assert.equal(todayBeijing(ms), '2026-03-02');
	const parts = beijingNowParts(ms);
	assert.equal(parts.today, '2026-03-02');
	assert.equal(parts.tomorrow, '2026-03-03');
	assert.equal(parts.weekdayIndex, new Date(ms + 8 * 3600 * 1000).getUTCDay());
});

test('todayBeijing UTC 00:00-08:00 边界仍为北京当日', () => {
	// 2026-03-01T00:30:00Z + 8h = 2026-03-01T08:30（北京）→ today=2026-03-01
	const ms = Date.parse('2026-03-01T00:30:00Z');
	assert.equal(todayBeijing(ms), '2026-03-01');
	// 2026-03-01T07:59:00Z + 8h = 2026-03-01T15:59（北京）→ 仍当日
	assert.equal(todayBeijing(Date.parse('2026-03-01T07:59:00Z')), '2026-03-01');
});
