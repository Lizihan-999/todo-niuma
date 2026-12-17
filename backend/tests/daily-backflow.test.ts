/**
 * 五期倒灌回归测试：验证「派生 completed=true → 客户端回传 {completed:false}」序列下，
 * 历史表状态与派生输出正确，且 completed 列始终为 false（每日任务）。
 *
 * 使用 JsonRepo 走本地路径测（无需真实 DB），验证 setDailyCompletion + updateTask 防御性纵深。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Task } from '@todo/shared';
import { todayBeijing } from '../src/beijing.js';
import { db } from '../src/store.js';
import { JsonRepo } from '../src/repo.js';

/** 构造一个每日任务夹具（直接推入 db.tasks 模拟存量） */
function makeDailyTask(id: string, title: string): Task & { doneDates?: string[] } {
	return {
		id,
		title,
		completed: false, // 每日任务的 completed 列恒 false
		priority: 'medium',
		tagIds: [],
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		recurrence: 'daily',
	};
}

/** 构造一个一次性任务夹具 */
function makeOnceTask(id: string, title: string): Task {
	return {
		id,
		title,
		completed: false,
		priority: 'medium',
		tagIds: [],
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		recurrence: 'once',
	};
}

test('倒灌回归：打勾 → 取消打勾 → 再打勾 全序列（JsonRepo）', async () => {
	// 清空内存 db
	db.tasks = [];
	db.tags = [];
	const repo = new JsonRepo();
	const today = todayBeijing();

	// 创建每日任务
	const daily = makeDailyTask('daily-1', '每日冥想');
	db.tasks.push(daily as Task);

	// 初始状态：未打勾
	const tasks = await repo.listTasks('local');
	const t = tasks.find((x) => x.id === 'daily-1')!;
	assert.equal(t.completed, false, '初始 completed 应为 false');
	assert.equal(t.doneToday, false, '初始 doneToday 应为 false');
	assert.equal(t.streak, 0, '初始 streak 应为 0');
	assert.equal(t.recurrence, 'daily');

	// 第一步：打勾（模拟 PATCH {completed: true} → setDailyCompletion）
	const result1 = await repo.setDailyCompletion('local', 'daily-1', true);
	assert.equal(result1.status, 'ok');
	assert.equal(result1.task!.completed, true, '打勾后 completed 应为 true');
	assert.equal(result1.task!.doneToday, true, '打勾后 doneToday 应为 true');
	assert.equal(result1.task!.streak, 1, '打勾后 streak 应为 1');

	// 验证存储层：doneDates 包含今天
	const stored1 = db.tasks.find((x) => x.id === 'daily-1') as any;
	assert.ok(stored1.doneDates.includes(today), 'doneDates 应包含今天');
	// completed 列仍为 false（每日任务的列值恒 false）
	assert.equal(stored1.completed, false, '每日任务的 completed 列应恒为 false');

	// 第二步：取消打勾（模拟客户端回传 {completed:false}——这正是倒灌场景）
	// 前端拿到 completed=true 后用户取消 → 发 PATCH {completed: false}
	// 路由层应走 setDailyCompletion(false) 而非 updateTask({completed:false})
	const result2 = await repo.setDailyCompletion('local', 'daily-1', false);
	assert.equal(result2.status, 'ok');
	assert.equal(result2.task!.completed, false, '取消后 completed 应为 false');
	assert.equal(result2.task!.doneToday, false, '取消后 doneToday 应为 false');
	assert.equal(result2.task!.streak, 0, '取消后 streak 应为 0');

	// 验证存储层：doneDates 不含今天
	const stored2 = db.tasks.find((x) => x.id === 'daily-1') as any;
	assert.ok(!stored2.doneDates.includes(today), 'doneDates 不应包含今天');
	assert.equal(stored2.completed, false, '取消后 completed 列仍为 false');

	// 第三步：再打勾
	const result3 = await repo.setDailyCompletion('local', 'daily-1', true);
	assert.equal(result3.status, 'ok');
	assert.equal(result3.task!.completed, true, '再打勾后 completed 应为 true');
	assert.equal(result3.task!.doneToday, true, '再打勾后 doneToday 应为 true');
	assert.equal(result3.task!.streak, 1, '再打勾后 streak 应为 1');

	const stored3 = db.tasks.find((x) => x.id === 'daily-1') as any;
	assert.ok(stored3.doneDates.includes(today), '再打勾后 doneDates 应包含今天');
	assert.equal(stored3.completed, false, 'completed 列始终为 false');
});

test('倒灌防御纵深：updateTask 对每日任务忽略 fields.completed', async () => {
	db.tasks = [];
	db.tags = [];
	const repo = new JsonRepo();
	const today = todayBeijing();

	// 创建每日任务并打勾
	const daily = makeDailyTask('daily-2', '每日阅读');
	db.tasks.push(daily as Task);
	await repo.setDailyCompletion('local', 'daily-2', true);

	// 模拟倒灌：客户端把派生的 completed=true 回传给 updateTask
	// updateTask 应忽略 fields.completed（防御性纵深第二道防线）
	const updated = await repo.updateTask('local', 'daily-2', { completed: false });
	assert.ok(updated !== null);
	// completed 应为派生值（今天仍在 doneDates 中 → true），而非 fields.completed=false
	assert.equal(
		updated!.completed,
		true,
		'防御纵深：updateTask 应忽略每日任务的 fields.completed',
	);
	assert.equal(updated!.doneToday, true);

	// 存储层 completed 列仍为 false
	const stored = db.tasks.find((x) => x.id === 'daily-2') as any;
	assert.equal(stored.completed, false, '每日任务 completed 列恒为 false');
});

test('一次性任务零回归：toTask 不输出 doneToday/streak 键', async () => {
	db.tasks = [];
	db.tags = [];
	const repo = new JsonRepo();

	const once = makeOnceTask('once-1', '买牛奶');
	db.tasks.push(once);

	const tasks = await repo.listTasks('local');
	const t = tasks.find((x) => x.id === 'once-1')!;
	assert.equal(t.recurrence, 'once');
	assert.equal(t.completed, false);
	// 一次性任务不应有 doneToday/streak 键
	assert.equal('doneToday' in t, false, '一次性任务不应有 doneToday 键');
	assert.equal('streak' in t, false, '一次性任务不应有 streak 键');
});

test('一次性任务 updateTask completed 正常写入', async () => {
	db.tasks = [];
	db.tags = [];
	const repo = new JsonRepo();

	const once = makeOnceTask('once-2', '写周报');
	db.tasks.push(once);

	// 一次性任务的 completed 应正常更新
	const updated = await repo.updateTask('local', 'once-2', { completed: true });
	assert.ok(updated !== null);
	assert.equal(updated!.completed, true, '一次性任务 completed 应正常写入');

	const stored = db.tasks.find((x) => x.id === 'once-2') as any;
	assert.equal(stored.completed, true, '一次性任务 completed 列应为 true');
});

test('setDailyCompletion 对非每日任务返回 not_daily', async () => {
	db.tasks = [];
	db.tags = [];
	const repo = new JsonRepo();

	const once = makeOnceTask('once-3', '一次性任务');
	db.tasks.push(once);

	const result = await repo.setDailyCompletion('local', 'once-3', true);
	assert.equal(result.status, 'not_daily');
	assert.equal(result.task, undefined);
});

test('setDailyCompletion 对不存在的任务返回 not_found', async () => {
	db.tasks = [];
	db.tags = [];
	const repo = new JsonRepo();

	const result = await repo.setDailyCompletion('local', 'nonexistent', true);
	assert.equal(result.status, 'not_found');
});

test('幂等性：重复打勾不产生重复记录', async () => {
	db.tasks = [];
	db.tags = [];
	const repo = new JsonRepo();
	const today = todayBeijing();

	const daily = makeDailyTask('daily-3', '每日跑步');
	db.tasks.push(daily as Task);

	// 打勾两次
	await repo.setDailyCompletion('local', 'daily-3', true);
	await repo.setDailyCompletion('local', 'daily-3', true);

	const stored = db.tasks.find((x) => x.id === 'daily-3') as any;
	const todayCount = stored.doneDates.filter((d: string) => d === today).length;
	assert.equal(todayCount, 1, '重复打勾不应产生重复记录');
});

test('countRecentCompletions 正确统计每日+一次性任务', async () => {
	db.tasks = [];
	db.tags = [];
	const repo = new JsonRepo();
	const today = todayBeijing();

	// 每日任务：今天打了卡
	const daily = makeDailyTask('daily-4', '每日打卡');
	db.tasks.push(daily as Task);
	await repo.setDailyCompletion('local', 'daily-4', true);

	// 一次性任务：刚完成
	const once = makeOnceTask('once-4', '刚完成的任务');
	once.completed = true;
	once.updatedAt = new Date().toISOString();
	db.tasks.push(once);

	// 一次性任务：很久以前完成（超出 7 日窗口）
	const old = makeOnceTask('once-5', '旧任务');
	old.completed = true;
	old.updatedAt = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
	db.tasks.push(old);

	const count = await repo.countRecentCompletions('local', today);
	// daily-4（今天打卡）+ once-4（近 7 日完成）= 2；once-5 超出窗口不计入
	assert.equal(count, 2);
});
