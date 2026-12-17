import assert from 'node:assert/strict';
import test from 'node:test';
import { parseGoalDraft } from '../src/plans/goal-draft.js';

test('goal planning keeps stages and leaves tasks undated without an explicit deadline', () => {
	const raw = JSON.stringify({
		deadlineEvidence: '',
		phases: [
			{
				title: '准备',
				items: [{ title: '整理资料', priority: 'high', dueDate: '2026-10-01' }],
			},
			{ title: '执行', items: [{ title: '完成申请', priority: 'medium' }] },
		],
	});
	const draft = parseGoalDraft(raw, '准备申请材料', '2026-09-28');
	assert.deepEqual(
		draft.map(({ phaseTitle, title, dueDate }) => ({ phaseTitle, title, dueDate })),
		[
			{ phaseTitle: '准备', title: '整理资料', dueDate: undefined },
			{ phaseTitle: '执行', title: '完成申请', dueDate: undefined },
		],
	);
	assert.notEqual(draft[0].phaseId, draft[1].phaseId);
});

test('only grounded dates within the optional deadline survive parsing', () => {
	const raw = JSON.stringify({
		deadlineEvidence: '2026-09-30',
		phases: [
			{
				title: '行动',
				items: [
					{ title: '第一步', dueDate: '2026-09-29' },
					{ title: '第二步', dueDate: '2026-10-03' },
				],
			},
		],
	});
	assert.equal(parseGoalDraft(raw, '2026-09-30 前完成', '2026-09-28')[0].dueDate, '2026-09-29');
	assert.equal(parseGoalDraft(raw, '完成目标', '2026-09-28')[0].dueDate, undefined);
	const vague = parseGoalDraft(raw.replace('2026-09-30', '下个月'), '下个月完成', '2026-09-28');
	assert.equal(vague[0].dueDate, undefined);
	const bounded = parseGoalDraft(raw, '完成目标', '2026-09-28', '2026-09-30');
	assert.equal(bounded[0].dueDate, '2026-09-29');
	assert.equal(bounded[1].dueDate, undefined);
});
