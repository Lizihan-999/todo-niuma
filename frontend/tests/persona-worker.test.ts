import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { TaskSortKey } from '@todo/shared';

// 画像冒烟（工作者/上班族）：优先级+截止日驱动、工作日 daily 站会、标签=项目、
// chat 渲染形状与 token 换算。全离线 fetch-mock，零后端/零 DB/零网络。
import { ApiError, aiApi, chatApi, taskApi } from '../src/api/client.js';
import { useTasks, isOverdueTask, todayStr } from '../src/composables/useTasks.js';
import { estimateCost, formatCny, formatTokens } from '../src/utils/tokenBudget.js';

import {
	WORKER_AI_PARSE,
	WORKER_CARE,
	WORKER_MESSAGES,
	WORKER_SESSIONS,
	WORKER_SESSIONS_SNAKE,
	WORKER_TAGS,
	WORKER_TASKS,
	WORKER_USAGE,
} from './fixtures/persona-worker.js';
import { fakeResponse, mockRouter } from './fixtures/helpers.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = join(HERE, '..', 'src');

/* ============ 列表 + 排序：GET /api/tasks?sortBy=… ============ */

test('工作者·默认排序：useTasks 首拉 createdAt desc（服务端排序）', async () => {
	const mock = mockRouter({ 'GET /api/tasks': () => fakeResponse(200, WORKER_TASKS) });
	const vm = useTasks();
	try {
		await vm.fetchTasks();
		assert.equal(mock.calls[0].url, '/api/tasks?sortBy=createdAt&order=desc');
		assert.equal(vm.sortBy.value, 'createdAt');
		assert.equal(vm.order.value, 'desc');
		assert.deepEqual(vm.tasks.value, WORKER_TASKS);
	} finally {
		vm.reset();
		mock.restore();
	}
});

test('工作者·setSort(priority, asc)：query 变更且清空军师排班；toggleOrder 翻转 asc↔desc', async () => {
	const mock = mockRouter({ 'GET /api/tasks': () => fakeResponse(200, WORKER_TASKS) });
	const vm = useTasks();
	try {
		await vm.fetchTasks();
		vm.applyAiRanking(['task-okr', 'task-deliver']); // 先让排班生效
		assert.equal(vm.aiRankingActive.value, true);

		await vm.setSort('priority', 'asc');
		assert.equal(mock.calls[1].url, '/api/tasks?sortBy=priority&order=asc');
		assert.equal(vm.aiRankingActive.value, false); // 切排序即还原（useTasks 契约）

		await vm.toggleOrder();
		assert.equal(mock.calls[2].url, '/api/tasks?sortBy=priority&order=desc');
	} finally {
		vm.reset();
		mock.restore();
	}
});

test('工作者·服务端按截止日排序的形状：dueDate asc，无 dueDate 的任务恒末尾', async () => {
	// 模拟 backend routes/tasks.ts compareTasks(sortBy=dueDate, asc) 的输出顺序：
	// 有 dueDate 按字典序升序，无 dueDate（项目B 需求梳理）恒排末尾、不受 asc/desc 影响
	const sorted = [
		WORKER_TASKS[2], // OKR 季度对齐（昨天，逾期）
		WORKER_TASKS[1], // 周会纪要整理（今天）
		WORKER_TASKS[0], // Q3 交付评审材料（+2 天）
		WORKER_TASKS[4], // 每日站会（daily，无 dueDate）
		WORKER_TASKS[3], // 项目B 需求梳理（无 dueDate）
	];
	const mock = mockRouter({ 'GET /api/tasks': () => fakeResponse(200, sorted) });
	try {
		const list = await taskApi.list({ sortBy: 'dueDate', order: 'asc' });
		assert.equal(mock.calls[0].url, '/api/tasks?sortBy=dueDate&order=asc');
		assert.deepEqual(
			list.map((t) => t.id),
			['task-okr', 'task-meeting', 'task-deliver', 'task-standup', 'task-b'],
		);
		const withDue = list.filter((t) => t.dueDate !== undefined);
		assert.deepEqual(
			withDue.map((t) => t.dueDate),
			[...withDue.map((t) => t.dueDate!)].sort(),
		); // 升序
		assert.equal(list[list.length - 1].dueDate, undefined);
	} finally {
		mock.restore();
	}
});

test('工作者·按项目标签筛选：tagId=项目A 只回该项目任务（含 daily 站会）', async () => {
	const projA = WORKER_TASKS.filter((t) => t.tagIds.includes('tag-proj-a'));
	const mock = mockRouter({ 'GET /api/tasks': () => fakeResponse(200, projA) });
	try {
		const list = await taskApi.list({ tagId: 'tag-proj-a' });
		assert.equal(mock.calls[0].url, '/api/tasks?tagId=tag-proj-a');
		assert.equal(list.length, 3);
		assert.ok(list.every((t) => t.tagIds.includes('tag-proj-a')));
		assert.ok(list.some((t) => t.recurrence === 'daily')); // 站会也在项目A下
	} finally {
		mock.restore();
	}
});

/* ============ 逾期 / 完成 / 乐观更新 ============ */

test('工作者·逾期判定与置顶：昨天截止未完成→逾期置顶，今天截止不算逾期', async () => {
	const mock = mockRouter({ 'GET /api/tasks': () => fakeResponse(200, WORKER_TASKS) });
	const vm = useTasks();
	try {
		await vm.fetchTasks();
		assert.equal(vm.overdueCount.value, 1);
		assert.equal(vm.displayTasks.value[0].id, 'task-okr'); // 逾期置顶（无 AI 排班时）
		assert.equal(isOverdueTask(WORKER_TASKS[1]), false); // 今天截止 → 不逾期
		assert.equal(isOverdueTask(WORKER_TASKS[4]), false); // daily 站会今日已打卡（completed=doneToday=true）
		assert.equal(
			isOverdueTask({ ...WORKER_TASKS[0], dueDate: '2020-01-01', completed: true }),
			false,
		); // 已完成不逾期
		assert.ok(todayStr().match(/^\d{4}-\d{2}-\d{2}$/));
	} finally {
		vm.reset();
		mock.restore();
	}
});

test('工作者·打完成：PATCH completed:true 回全量 Task；404 时乐观更新回滚', async () => {
	const done = { ...WORKER_TASKS[0], completed: true };
	const mock = mockRouter({
		'GET /api/tasks': () => fakeResponse(200, WORKER_TASKS),
		'PATCH /api/tasks/task-deliver': () => fakeResponse(200, done),
		'PATCH /api/tasks/task-b': () => fakeResponse(404, { error: 'task not found: task-b' }),
	});
	const vm = useTasks();
	try {
		await vm.fetchTasks();
		const updated = await vm.toggleComplete(WORKER_TASKS[0]);
		assert.deepEqual(mock.calls[1].body, { completed: true });
		assert.equal(updated.completed, true);
		assert.equal(vm.tasks.value.find((t) => t.id === 'task-deliver')?.completed, true);

		await assert.rejects(
			() => vm.toggleComplete(WORKER_TASKS[3]),
			(err: unknown) => {
				assert.ok(err instanceof ApiError);
				assert.equal(err.status, 404);
				return true;
			},
		);
		// 失败回滚：task-b 本地态回到快照（仍未完成）
		assert.equal(vm.tasks.value.find((t) => t.id === 'task-b')?.completed, false);
		assert.equal(vm.error.value, 'task not found: task-b');
	} finally {
		vm.reset();
		mock.restore();
	}
});

test('工作者·军师排班：applyAiRanking 重排、未知 id 沉底、空数组视为清除', async () => {
	const mock = mockRouter({ 'GET /api/tasks': () => fakeResponse(200, WORKER_TASKS) });
	const vm = useTasks();
	try {
		await vm.fetchTasks();
		vm.applyAiRanking(['task-b', 'task-ghost', 'task-deliver']);
		assert.equal(vm.aiRankingActive.value, true);
		const ids = vm.displayTasks.value.map((t) => t.id);
		assert.equal(ids[0], 'task-b'); // 按 AI 排名重排，逾期置顶规则让位
		assert.equal(ids[1], 'task-deliver');
		// 未知 id（task-ghost 不在列表）不进 displayTasks；未排名的（meeting/okr/standup）沉底且保持原相对顺序
		// （Array.sort 稳定性 × WORKER_TASKS 夹具序：deliver, meeting, okr, b, standup）
		assert.equal(ids.includes('task-ghost'), false);
		assert.deepEqual(ids.slice(2), ['task-meeting', 'task-okr', 'task-standup']);

		vm.applyAiRanking([]); // 空数组 = 清除排班 → 回到逾期置顶
		assert.equal(vm.aiRankingActive.value, false);
		assert.equal(vm.displayTasks.value[0].id, 'task-okr');
	} finally {
		vm.reset();
		mock.restore();
	}
});

/* ============ 每日站会：daily 派生形状 ============ */

test('工作者·每日站会：daily 派生 completed=doneToday=true、streak=22；打卡请求体只含 completed', async () => {
	const standup = WORKER_TASKS[4];
	assert.equal(standup.recurrence, 'daily');
	assert.equal(standup.doneToday, true);
	assert.equal(standup.completed, true); // repo.ts toTask：daily 的 completed 是纯派生量
	assert.equal(standup.streak, 22);
	assert.equal(standup.dueDate, undefined); // 每日任务无截止日概念

	const mock = mockRouter({
		'PATCH /api/tasks/task-standup': () =>
			fakeResponse(200, { ...standup, doneToday: false, completed: false, streak: 22 }),
	});
	try {
		const undone = await taskApi.update('task-standup', { completed: false }); // 撤销今日打卡
		assert.deepEqual(mock.calls[0].body, { completed: false });
		assert.equal(undone.doneToday, false);
		assert.equal(undone.streak, 22); // 当日撤销不打断历史 streak（后端 computeStreak 口径）
	} finally {
		mock.restore();
	}
});

/* ============ AI 军师拆解会议纪要 ============ */

test('工作者·AI 拆会议纪要：请求体 { text }、响应 items 带 description/priority/dueDate', async () => {
	const mock = mockRouter({
		'POST /api/ai/parse-text': () => fakeResponse(200, WORKER_AI_PARSE),
	});
	try {
		const result = await aiApi.parseText({
			text: '会议纪要：1. 客户反馈清单今天整理 2. 约会议室复盘',
		});
		assert.deepEqual(mock.calls[0].url, '/api/ai/parse-text');
		assert.equal(typeof (mock.calls[0].body as { text: string }).text, 'string');
		assert.equal(result.items.length, 2);
		assert.equal(result.items[0].priority, 'high');
		assert.match(result.items[0].dueDate!, /^\d{4}-\d{2}-\d{2}$/);
		assert.equal(result.items[1].dueDate, undefined); // 无截止的草稿不带 dueDate 键值
		assert.equal(result.dropped, 0);
	} finally {
		mock.restore();
	}
});

/* ============ chat 会话 / 消息渲染形状 ============ */

test('工作者·会话列表：裸数组直通；snake_case last_active_at 防御性归一为 lastActiveAt', async () => {
	const mock = mockRouter({ 'GET /api/chat/sessions': () => fakeResponse(200, WORKER_SESSIONS) });
	try {
		assert.deepEqual(await chatApi.listSessions(), WORKER_SESSIONS);
	} finally {
		mock.restore();
	}
	const mock2 = mockRouter({
		'GET /api/chat/sessions': () => fakeResponse(200, WORKER_SESSIONS_SNAKE),
	});
	try {
		const list = await chatApi.listSessions();
		assert.equal(list.length, 1);
		assert.equal(list[0].lastActiveAt, WORKER_SESSIONS_SNAKE[0].last_active_at); // 归一成功
		assert.equal(list[0].title, null); // title/summary 可为 null（toSession 契约）
	} finally {
		mock2.restore();
	}
});

test('工作者·会话详情：顶层展开 { ...session, messages, usage }（无 session 包裹）', async () => {
	const detail = { ...WORKER_SESSIONS[0], messages: WORKER_MESSAGES, usage: WORKER_USAGE };
	const mock = mockRouter({ 'GET /api/chat/sessions/sess-w-1': () => fakeResponse(200, detail) });
	try {
		const got = await chatApi.getSession('sess-w-1');
		assert.equal(got.session, undefined); // 后端展开在顶层，session 包裹位仅防御性兼容
		assert.equal(got.id, 'sess-w-1');
		assert.equal(got.title, '排优先级');
		assert.deepEqual(got.usage, WORKER_USAGE);
		assert.equal(got.messages.length, 3);
	} finally {
		mock.restore();
	}
});

test('工作者·消息渲染形状：role∈{user,assistant,tool}，tool 名藏在 content JSON，后端从不回 toolName', async () => {
	const detail = { ...WORKER_SESSIONS[0], messages: WORKER_MESSAGES, usage: WORKER_USAGE };
	const mock = mockRouter({ 'GET /api/chat/sessions/sess-w-1': () => fakeResponse(200, detail) });
	try {
		const { messages } = await chatApi.getSession('sess-w-1');
		assert.deepEqual(
			messages.map((m) => m.role),
			['user', 'tool', 'assistant'],
		);
		const tool = messages[1];
		assert.equal('toolName' in tool, false);
		const parsed = JSON.parse(tool.content) as { name: string; ok: boolean; brief?: string };
		assert.equal(parsed.name, 'list_tasks'); // ChatPanel 的解析路径：content JSON 里取工具名
		assert.equal(parsed.ok, true);
		// user/tool 行 tokens 为 null，assistant 行才有计数（chat-repo toMessage 契约）
		assert.equal(messages[0].tokensIn, null);
		assert.equal(messages[2].tokensIn, 2100);
		assert.equal(messages[2].tokensOut, 480);
	} finally {
		mock.restore();
	}
});

test('工作者·会话用量换算：usage.tokensIn/Out → estimateCost(qwen-plus) → formatCny/formatTokens 展示', async () => {
	const e = estimateCost(WORKER_USAGE.tokensIn, WORKER_USAGE.tokensOut, 'qwen-plus');
	assert.equal(e.estimated, false); // 精确档
	assert.equal(e.cny, 0.00264); // 2100/1000×0.0008 + 480/1000×0.002 = 0.00168+0.00096
	assert.equal(formatCny(e.cny), '¥0.0026'); // <¥1 → 4 位小数
	assert.equal(formatTokens(WORKER_USAGE.tokensIn), '2.1k');
	assert.equal(formatTokens(WORKER_USAGE.tokensOut), '480');
});

/* ============ sendSSE：JSON 模式与流前错误 ============ */

test('工作者·sendSSE JSON 模式：200 原样返回 Response 由调用方判 ct，整段 ChatJsonReply 可读', async () => {
	const jsonReply = {
		sessionId: 'sess-w-1',
		reply: '先做 OKR 对齐。',
		toolTrace: [],
		usage: { ...WORKER_USAGE, model: 'qwen-plus' },
	};
	const mock = mockRouter({ 'POST /api/chat/send': () => fakeResponse(200, jsonReply) });
	try {
		const res = await chatApi.sendSSE({ sessionId: 'sess-w-1', message: '今天先干哪个？' });
		assert.equal(res.ok, true);
		assert.deepEqual(mock.calls[0].body, { sessionId: 'sess-w-1', message: '今天先干哪个？' });
		assert.deepEqual(await res.json(), jsonReply);
	} finally {
		mock.restore();
	}
});

test('工作者·sendSSE 流前错误：402 AI_KEY_REQUIRED 抛 ApiError 且透传业务码', async () => {
	const mock = mockRouter({
		'POST /api/chat/send': () =>
			fakeResponse(402, { error: '还没配军师钥匙', code: 'AI_KEY_REQUIRED' }),
	});
	try {
		await assert.rejects(
			() => chatApi.sendSSE({ message: '在吗' }),
			(err: unknown) => {
				assert.ok(err instanceof ApiError);
				assert.equal(err.status, 402);
				assert.equal(err.code, 'AI_KEY_REQUIRED');
				assert.equal(err.isUnauthorized, false);
				return true;
			},
		);
	} finally {
		mock.restore();
	}
});

test('工作者·主动关怀：CarePayload { message, stats{overdue,today,doneWeek}, generatedAt }', async () => {
	const mock = mockRouter({
		'GET /api/chat/care': () => fakeResponse(200, { care: WORKER_CARE }),
	});
	try {
		const care = await chatApi.getCare();
		assert.deepEqual(care, WORKER_CARE);
		assert.equal(care!.stats.overdue, 1);
		assert.ok(Number.isFinite(Date.parse(care!.generatedAt))); // ISO 时间
	} finally {
		mock.restore();
	}
});

/* ============ 缺口演示：「工作日 daily」表达不了 ============ */

test('工作者·缺口：站会只想工作日重复，但 recurrence 无 weekday/workdays 档', () => {
	// 契约事实（只读源码文本）：Recurrence 联合类型全域仅 once|daily
	const sharedSrc = readFileSync(join(SRC_DIR, '..', '..', 'shared', 'src', 'index.ts'), 'utf8');
	const m = sharedSrc.match(/export type Recurrence = ([^;]+);/);
	assert.ok(m);
	const options = m[1].split('|').map((s) => s.trim().replace(/'/g, ''));
	assert.deepEqual(options.sort(), ['daily', 'once']);
	for (const wanted of ['weekday', 'workdays', 'weekly']) {
		assert.equal(options.includes(wanted), false, `${wanted} 不应存在`);
	}
	// TaskSortKey 也仅三键：排序维度没有「工作日优先」这类概念
	const sortKeys = sharedSrc.match(/export type TaskSortKey = ([^;]+);/);
	assert.ok(sortKeys);
	assert.deepEqual(
		sortKeys[1]
			.split('|')
			.map((s) => s.trim().replace(/'/g, ''))
			.sort(),
		['createdAt', 'dueDate', 'priority'],
	);

	// 后果现场：站会建成 daily 后，夹具里它与其他每日任务无差别——
	// 周末是否出现由后端逐日打卡记录决定，前端契约无法表达「跳过周末」
	const standup = WORKER_TASKS[4];
	assert.equal(standup.recurrence, 'daily');
	const legal = ['once', 'daily'] satisfies Recurrence[];
	assert.equal(legal.includes(standup.recurrence), true);
	const sortKey: TaskSortKey = 'priority';
	assert.ok(['dueDate', 'priority', 'createdAt'].includes(sortKey));
});
