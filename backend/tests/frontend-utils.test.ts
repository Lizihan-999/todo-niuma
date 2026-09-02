import test from 'node:test';
import assert from 'node:assert/strict';

// C10 前端纯函数离线单测：通过相对路径 import 前端源码（tsx 运行时无需路径别名，type-only import 被擦除）
import { safeSlice } from '../../frontend/src/utils/safeSlice.js';
import { badgeOf } from '../../frontend/src/utils/kbBadge.js';

/* ============ safeSlice 测试 ============ */

test('safeSlice: ASCII 边界截断', () => {
	assert.equal(safeSlice('hello world', 5), 'hello');
	assert.equal(safeSlice('abc', 10), 'abc'); // max > length 原样返回
});

test('safeSlice: emoji 不留孤立代理项', () => {
	// 😀 占 2 个 UTF-16 code unit，但只有 1 个码点
	const s = 'a'.repeat(1999) + '\u{1F600}'; // 2000 码点（1999 a + 1 emoji）
	const sliced = safeSlice(s, 1999);
	assert.equal(sliced.length, 1999); // 全是 ASCII a
	assert.equal(sliced, 'a'.repeat(1999));
	// 截断 2000 码点应包含完整 emoji
	const full = safeSlice(s, 2000);
	assert.equal(full, s);
});

test('safeSlice: emoji 在 max 边界上——截掉而非劈成两半', () => {
	// 'ab😀cd' = 5 码点（a, b, 😀, c, d），UTF-16 length = 6
	const s = 'ab\u{1F600}cd';
	assert.equal(safeSlice(s, 3), 'ab\u{1F600}'); // 包含 emoji 整体
	assert.equal(safeSlice(s, 2), 'ab'); // 截在 emoji 前
	// 验证没有孤立代理项
	for (const cp of safeSlice(s, 3)) {
		const code = cp.codePointAt(0)!;
		assert.ok(code < 0xd800 || code > 0xdfff, '不应有孤立代理项');
	}
});

test('safeSlice: max 大于串长时原样返回', () => {
	assert.equal(safeSlice('短', 100), '短');
	assert.equal(safeSlice('abc', 3), 'abc');
});

test('safeSlice: 空串', () => {
	assert.equal(safeSlice('', 10), '');
	assert.equal(safeSlice('', 0), '');
});

test('safeSlice: max=0', () => {
	assert.equal(safeSlice('hello', 0), '');
	assert.equal(safeSlice('\u{1F600}', 0), '');
});

test('safeSlice: 负数 max', () => {
	assert.equal(safeSlice('hello', -1), '');
});

/* ============ badgeOf 测试 ============ */

test('badgeOf: 非 note 源走旧映射（零回归）', () => {
	assert.deepEqual(badgeOf({ id: '1', content: '', source: 'pdf', createdAt: '' }), {
		label: 'PDF 导入 📄',
		cls: 'kb-src--pdf',
	});
	assert.deepEqual(badgeOf({ id: '2', content: '', source: 'task', createdAt: '' }), {
		label: '任务沉淀 ✅',
		cls: 'kb-src--task',
	});
	assert.deepEqual(badgeOf({ id: '3', content: '', source: 'image', createdAt: '' }), {
		label: '识图入库 🖼️',
		cls: 'kb-src--image',
	});
});

test('badgeOf: note + sourceRef 有扩展名 → 派生对应徽章', () => {
	assert.deepEqual(
		badgeOf({ id: '4', content: '', source: 'note', sourceRef: 'doc.docx', createdAt: '' }),
		{
			label: 'DOCX 📘',
			cls: 'kb-src--docx',
		},
	);
	assert.deepEqual(
		badgeOf({ id: '5', content: '', source: 'note', sourceRef: 'page.html', createdAt: '' }),
		{
			label: 'HTML 🌐',
			cls: 'kb-src--html',
		},
	);
	assert.deepEqual(
		badgeOf({ id: '6', content: '', source: 'note', sourceRef: 'readme.md', createdAt: '' }),
		{
			label: 'Markdown 📝',
			cls: 'kb-src--md',
		},
	);
	assert.deepEqual(
		badgeOf({ id: '7', content: '', source: 'note', sourceRef: 'app.py', createdAt: '' }),
		{
			label: 'Python 🐍',
			cls: 'kb-src--code',
		},
	);
	assert.deepEqual(
		badgeOf({ id: '8', content: '', source: 'note', sourceRef: 'main.ts', createdAt: '' }),
		{
			label: 'TS 📜',
			cls: 'kb-src--code',
		},
	);
	assert.deepEqual(
		badgeOf({ id: '9', content: '', source: 'note', sourceRef: 'notes.txt', createdAt: '' }),
		{
			label: 'TXT 📄',
			cls: 'kb-src--txt',
		},
	);
});

test('badgeOf: note + sourceRef 大写扩展名 → 小写归一后命中', () => {
	assert.deepEqual(
		badgeOf({ id: '10', content: '', source: 'note', sourceRef: 'REPORT.DOCX', createdAt: '' }),
		{
			label: 'DOCX 📘',
			cls: 'kb-src--docx',
		},
	);
});

test('badgeOf: note + sourceRef 无扩展名 → 回落 note 徽章', () => {
	assert.deepEqual(
		badgeOf({ id: '11', content: '', source: 'note', sourceRef: 'noext', createdAt: '' }),
		{
			label: '手写笔记 📝',
			cls: 'kb-src--note',
		},
	);
});

test('badgeOf: note + sourceRef 为空/undefined → 回落 note 徽章', () => {
	assert.deepEqual(badgeOf({ id: '12', content: '', source: 'note', createdAt: '' }), {
		label: '手写笔记 📝',
		cls: 'kb-src--note',
	});
	assert.deepEqual(
		badgeOf({ id: '13', content: '', source: 'note', sourceRef: '', createdAt: '' }),
		{
			label: '手写笔记 📝',
			cls: 'kb-src--note',
		},
	);
});

test('badgeOf: note + 未知扩展名 → 回落 note 徽章', () => {
	assert.deepEqual(
		badgeOf({ id: '14', content: '', source: 'note', sourceRef: 'file.xyz', createdAt: '' }),
		{
			label: '手写笔记 📝',
			cls: 'kb-src--note',
		},
	);
});
