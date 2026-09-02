import test from 'node:test';
import assert from 'node:assert/strict';
import { rrfMerge, orderCandidates, HYBRID_DIST_MAX } from '../src/ai/hybrid.js';

test('rrfMerge: 双腿融合，同 id 跨腿分数相加，按分数降序', () => {
	const vecLeg = [
		{ id: 'a', content: 'A' },
		{ id: 'b', content: 'B' },
	];
	const kwLeg = [
		{ id: 'b', content: 'B' },
		{ id: 'c', content: 'C' },
	];
	const merged = rrfMerge([vecLeg, kwLeg], 60);
	// b 在两腿都出现 → 分数最高，排第一
	assert.equal(merged[0].id, 'b');
	assert.equal(merged.length, 3);
	const byId = new Map(merged.map((m) => [m.id, m.rrfScore]));
	// a: 1/(60+1)；b: 1/(60+2)+1/(60+1)；c: 1/(60+2)
	assert.ok(byId.get('b')! > byId.get('a')!);
	assert.ok(byId.get('b')! > byId.get('c')!);
	assert.ok(byId.get('a')! > byId.get('c')!);
});

test('rrfMerge: 保留首次出现的条目内容；空腿贡献 0 分', () => {
	const merged = rrfMerge([[{ id: 'x', content: 'first' }], []], 60);
	assert.equal(merged.length, 1);
	assert.equal(merged[0].id, 'x');
	assert.equal(merged[0].content, 'first');
});

test('orderCandidates: perm 为 null 回退原序', () => {
	const cands = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
	assert.deepEqual(orderCandidates(cands, null), cands);
});

test('orderCandidates: 按 perm 重排，未覆盖的按原序补尾部', () => {
	const cands = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
	const ordered = orderCandidates(cands, [2, 0]);
	assert.deepEqual(
		ordered.map((c) => c.id),
		['c', 'a', 'b'],
	);
});

test('orderCandidates: 越界/重复/非整数下标被防御性跳过', () => {
	const cands = [{ id: 'a' }, { id: 'b' }];
	const ordered = orderCandidates(cands, [5, 1, 1, -1, 1.5, 0]);
	assert.deepEqual(
		ordered.map((c) => c.id),
		['b', 'a'],
	);
});

test('HYBRID_DIST_MAX: C7 单一真相源导出且为 0.6', () => {
	assert.equal(HYBRID_DIST_MAX, 0.6);
});
