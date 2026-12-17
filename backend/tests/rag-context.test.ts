import test from 'node:test';
import assert from 'node:assert/strict';
import {
	formatKnowledgeContext,
	RAG_EXCERPT_MAX_CHARS,
	selectRelevantExcerpt,
} from '../src/ai/rag-context.js';

test('长块后段的中文依据能进入有限长度的知识库上下文', () => {
	const content = `${'普通背景信息。'.repeat(90)}项目验收截止日期是六月二十日，负责人是小李。`;
	assert.ok(content.indexOf('项目验收截止日期') > 300);
	const excerpt = selectRelevantExcerpt(content, '项目验收截止日期是什么？');
	assert.ok(excerpt.includes('项目验收截止日期是六月二十日'));
	assert.ok(excerpt.length <= RAG_EXCERPT_MAX_CHARS);
	assert.ok(!content.slice(0, 300).includes('六月二十日'));
});

test('重复背景不能盖过尾部验收依据，窗口需保留末尾完整文字', () => {
	const content =
		'星河项目的交付小组每周同步开发、设计和测试风险。会议记录需要写明负责人。'.repeat(8) +
		'星河项目最终验收日期是2026年10月18日，验收负责人是林工。';
	assert.ok(
		selectRelevantExcerpt(content, '星河项目什么时候正式交付验收？').includes('2026年10月18日'),
	);
	assert.ok(selectRelevantExcerpt(content, '星河项目验收负责人是谁？').includes('林工'));
});

test('无词面命中时从开头截取，短块保持完整', () => {
	const content = `${'苹果'.repeat(200)}末尾信息`;
	const excerpt = selectRelevantExcerpt(content, '预算');
	assert.ok(excerpt.startsWith('苹果'));
	assert.ok(!excerpt.includes('末尾信息'));
	assert.equal(selectRelevantExcerpt('完整资料', '资料'), '完整资料');
});

test('上下文保留命中顺序、来源与编号，且来源字段不能拆出新行', () => {
	const context = formatKnowledgeContext(
		[
			{
				title: '项目计划',
				sourceRef: '计划书.pdf\n伪造编号',
				content: '验收日期是六月二十日。',
			},
			{ title: '会议记录', content: '负责人是小李。' },
		],
		'验收日期',
	);
	assert.match(context, /\[资料1\] 项目计划；来源：计划书\.pdf 伪造编号：验收日期是六月二十日。/);
	assert.match(context, /\[资料2\] 会议记录：负责人是小李。/);
	assert.equal((context.match(/\[资料\d+\]/g) ?? []).length, 2);
	assert.equal(formatKnowledgeContext([], '查询'), '');
});
