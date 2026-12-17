/**
 * 任务 #56 Part 2 — 后端「用户画像」离线逻辑测试（路径 d：全离线、零 DB、零网络）。
 *
 * 范式沿用 daily-backflow.test.ts：JsonRepo（src/repo.ts）+ 内存 db 单例（src/store.ts 的 db），
 * 直接对纯函数（src/validate.ts、src/daily.ts）与 JsonRepo 断言，不起 express、不发任何 SQL/fetch，
 * 可在 `node --import tsx --test tests/*.test.ts` 下稳定跑绿。
 *
 * 三画像夹具：
 *   - 学生：课程/考试/作业（once + dueDate）、每日背单词（daily + streak）、标签=科目；
 *   - 上班族/工作者：会议/交付/OKR（priority + dueDate）、工作日每日站会（daily）、标签=项目/部门；
 *   - 自由工作者：多客户任务（标签=客户/业务线）、Token 计费敏感、每月报税（recurrence 表达不了）。
 *
 * 覆盖边界（重要，务必对照）：
 *   ✅ 覆盖：任务 CRUD 校验、标签 CRUD + 级联删除、批量入库（≤20，repo 层 + 逐条 validate）、
 *           recurrence 派生（once/daily）、每日完成记录 + streak（daily.ts computeStreak）、
 *           错误码/结局值映射（duplicate→409 / not_found→404 / not_daily / null / false）。
 *   ❌ 不覆盖：KB（知识库）/ chat（陪伴 Agent）/ user_memories（记忆）/ AI 拆解 —— 这些是 Postgres-only
 *           （独立模块 src/kb-repo.ts、src/chat-repo.ts、src/memory-repo.ts + routes/ai|chat|kb，
 *            无 JsonRepo 兜底，无云库时路由直接 503），离线不可测。
 *   ❌ 不覆盖：HTTP 层本身（401 鉴权、真实状态码、express 中间件）——需起服务 + JWT，超出离线单测范围；
 *           此处以「repo 结局值 + validate 错误串」等价覆盖路由的判定输入。
 *   ⚠️ 路由层的 BATCH_MAX=20（routes/tasks.ts:29）是 HTTP 边界；离线仅能覆盖 repo.createTasks 的
 *           批量落库语义 + 逐条 validate（与路由 forEach 校验同款函数），>20 的 400 拒绝属路由职责。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Recurrence, Tag, Task } from '@todo/shared';
import { todayBeijing } from '../src/beijing.js';
import { computeStreak, isDaily, STREAK_WINDOW_DAYS } from '../src/daily.js';
import { db } from '../src/store.js';
import { JsonRepo } from '../src/repo.js';
import {
	checkDescription,
	checkDueDate,
	checkPriority,
	checkRecurrence,
	checkTagColor,
	checkTagIds,
	checkTagName,
	checkTitle,
	combineErrors,
	DESCRIPTION_MAX_LENGTH,
	PRIORITIES,
	RECURRENCES,
	TAG_NAME_MAX_LENGTH,
	TITLE_MAX_LENGTH,
} from '../src/validate.js';

const DAY_MS = 24 * 3600 * 1000;

/** 清空内存 db，保证用例间零串扰（每个 test 起手调用） */
function resetDb(): void {
	db.tasks = [];
	db.tags = [];
}

/**
 * 相对今天（北京时间）偏移 offset 天的 'YYYY-MM-DD'。
 * 以北京正午为基准做纯日历偏移，规避午夜/跨月边界（与 daily.ts prevBeijingDay 同款思路）。
 * offset<0 为过去，offset=0 为今天。
 */
function beijingDayOffset(offset: number): string {
	const noonMs = Date.parse(`${todayBeijing()}T12:00:00+08:00`);
	return todayBeijing(noonMs + offset * DAY_MS);
}

/** 每日任务夹具（可选预置完成历史 doneDates，模拟存量打卡） */
function makeDailyTask(
	id: string,
	title: string,
	doneDates: string[] = [],
): Task & { doneDates?: string[] } {
	return {
		id,
		title,
		completed: false, // 每日任务 completed 列恒 false（真相只在 doneDates / task_completions）
		priority: 'medium',
		tagIds: [],
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		recurrence: 'daily',
		doneDates,
	};
}

/** 一次性任务夹具 */
function makeOnceTask(id: string, title: string, extra: Partial<Task> = {}): Task {
	return {
		id,
		title,
		completed: false,
		priority: 'medium',
		tagIds: [],
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		recurrence: 'once',
		...extra,
	};
}

/** 标签夹具 */
function makeTag(id: string, name: string, color?: string): Tag {
	const tag: Tag = { id, name, createdAt: new Date().toISOString() };
	if (color !== undefined) tag.color = color;
	return tag;
}

/* ==========================================================================
 * 画像一：学生（科目标签 / 作业考试 once+dueDate / 每日背单词 daily+streak）
 * ========================================================================== */

test('学生：科目标签 CRUD + 重名唯一约束（duplicate → 路由 409 语义）', async () => {
	resetDb();
	const repo = new JsonRepo();

	// 建三个科目标签
	for (const t of [
		makeTag('sub-math', '数学', '#ff0000'),
		makeTag('sub-eng', '英语'),
		makeTag('sub-phy', '物理'),
	]) {
		const out = await repo.createTag('local', t);
		assert.equal(out.duplicate, false, `建标签 ${t.name} 不应重复`);
		assert.deepEqual(out.tag, t);
	}
	assert.equal((await repo.listTags('local')).length, 3);

	// 重名（同 name）→ duplicate:true（routes/tags.ts 据此回 409 tag name already exists）
	const dup = await repo.createTag('local', makeTag('sub-math-2', '数学'));
	assert.equal(dup.duplicate, true, '重名标签应触发 duplicate（409 语义）');
	assert.equal(dup.tag, undefined);

	// 改名到已存在的名字 → duplicate:true
	const renamed = await repo.updateTag('local', 'sub-eng', { name: '物理' });
	assert.equal(renamed.duplicate, true, '改名撞到已有标签名应 duplicate');

	// 正常改名 + 清除颜色（color:null → 删除 color 键）
	const ok = await repo.updateTag('local', 'sub-math', { name: '高等数学', color: null });
	assert.equal(ok.duplicate, false);
	assert.equal(ok.tag!.name, '高等数学');
	assert.equal('color' in ok.tag!, false, 'color:null 应清除颜色键');

	// 改不存在的标签 → { duplicate:false, tag:undefined }（路由先 listTags 预检 → 404）
	const missing = await repo.updateTag('local', 'nope', { name: 'x' });
	assert.equal(missing.tag, undefined);
	assert.equal(missing.duplicate, false);
});

test('学生：作业/考试 once 任务字段校验（title/description/priority/dueDate/tagIds）', () => {
	// 这些校验即 routes/tasks.ts POST/PATCH 用来产出 400 { error } 的同一批纯函数
	assert.equal(checkTitle('完成高数第三章习题'), null, '合法标题');
	assert.match(checkTitle('')!, /non-empty/, '空标题应报错');
	assert.match(checkTitle('   ')!, /non-empty/, '纯空白标题应报错');
	assert.match(checkTitle('x'.repeat(TITLE_MAX_LENGTH + 1))!, /at most 200/, '超长标题应报错');

	assert.equal(checkDescription('证明题：用归纳法'), null);
	assert.match(checkDescription('a'.repeat(DESCRIPTION_MAX_LENGTH + 1))!, /at most 2000/);

	assert.equal(checkPriority('high'), null);
	assert.match(checkPriority('urgent')!, /priority must be one of/, '非法优先级');

	// 考试截止日：合法日期 vs 格式错误 vs 不存在的日历日
	assert.equal(checkDueDate('2026-06-07'), null);
	assert.match(checkDueDate('2026/06/07')!, /YYYY-MM-DD/, '格式错误');
	assert.match(checkDueDate('2026-02-30')!, /not a real calendar date/, '2 月 30 日不存在');

	// tagIds 必须都是已知标签 id（未知 id → 400）
	const tags = [makeTag('sub-math', '数学')];
	assert.equal(checkTagIds(['sub-math'], tags), null);
	assert.match(checkTagIds(['sub-math', 'ghost'], tags)!, /unknown tag id/);
	assert.match(checkTagIds('not-array', tags)!, /must be an array/);
});

test('学生：once 任务 CRUD 全流程（create/list/update/delete）+ 结局值映射', async () => {
	resetDb();
	const repo = new JsonRepo();
	await repo.createTag('local', makeTag('sub-math', '数学'));

	// create
	const hw = makeOnceTask('stu-hw-1', '高数习题 3.2', {
		dueDate: '2026-09-10',
		priority: 'high',
		tagIds: ['sub-math'],
	});
	await repo.createTask('local', hw);
	let list = await repo.listTasks('local');
	assert.equal(list.length, 1);
	assert.equal(list[0].title, '高数习题 3.2');
	assert.equal(list[0].dueDate, '2026-09-10');
	assert.equal(list[0].recurrence, 'once');

	// update：改标题 + 清除 dueDate（dueDate:null → 删除键）
	const upd = await repo.updateTask('local', 'stu-hw-1', {
		title: '高数习题 3.2（订正）',
		dueDate: null,
	});
	assert.ok(upd);
	assert.equal(upd!.title, '高数习题 3.2（订正）');
	assert.equal('dueDate' in upd!, false, 'dueDate:null 应清除');

	// update 不存在 → null（routes/tasks.ts 据此回 404 task not found）
	assert.equal(await repo.updateTask('local', 'ghost', { title: 'x' }), null);

	// delete 存在 → true；再 delete → false（404）
	assert.equal(await repo.deleteTask('local', 'stu-hw-1'), true);
	assert.equal(await repo.deleteTask('local', 'stu-hw-1'), false);
	list = await repo.listTasks('local');
	assert.equal(list.length, 0);
});

test('学生：每日背单词 daily + streak（连续/宽限/断签/去重，daily.ts computeStreak）', async () => {
	resetDb();
	const repo = new JsonRepo();
	const today = todayBeijing();

	// 纯函数 computeStreak 语义穷举
	assert.equal(
		computeStreak([beijingDayOffset(0), beijingDayOffset(-1), beijingDayOffset(-2)], today),
		3,
		'今天在内连续 3 天',
	);
	assert.equal(
		computeStreak([beijingDayOffset(-1), beijingDayOffset(-2)], today),
		2,
		'宽限态：今天没打但昨天打了 → 连续未断',
	);
	assert.equal(
		computeStreak([beijingDayOffset(0), beijingDayOffset(-2)], today),
		1,
		'中间缺昨天 → 只数到今天',
	);
	assert.equal(
		computeStreak([beijingDayOffset(-2), beijingDayOffset(-3)], today),
		0,
		'昨天/今天都没打 → 断签 0',
	);
	assert.equal(
		computeStreak([beijingDayOffset(0), beijingDayOffset(0), beijingDayOffset(-1)], today),
		2,
		'入参含重复 → Set 去重后正确',
	);
	assert.equal(computeStreak([], today), 0, '无记录 → 0');

	// 经 JsonRepo：预置过去两天打卡，今天签到 → streak=3、doneToday=true
	const word = makeDailyTask('stu-word', '每日背单词 30 个', [
		beijingDayOffset(-1),
		beijingDayOffset(-2),
	]);
	db.tasks.push(word as Task);

	const before = (await repo.listTasks('local')).find((t) => t.id === 'stu-word')!;
	assert.equal(before.doneToday, false, '今天还没打');
	assert.equal(before.streak, 2, '宽限态 streak=2');

	const res = await repo.setDailyCompletion('local', 'stu-word', true);
	assert.equal(res.status, 'ok');
	assert.equal(res.task!.doneToday, true);
	assert.equal(res.task!.completed, true, '每日任务 completed 是派生只读量');
	assert.equal(res.task!.streak, 3, '今天补上 → 连续 3 天');

	// 存储层：completed 列恒 false，真相只在 doneDates
	const stored = db.tasks.find((t) => t.id === 'stu-word') as any;
	assert.equal(stored.completed, false, '每日任务 completed 列恒 false');
	assert.ok(stored.doneDates.includes(today));
	// 内部字段 doneDates 不泄漏到 API 输出
	assert.equal('doneDates' in res.task!, false, 'doneDates 属内部存储，不进响应体');
});

/* ==========================================================================
 * 画像二：上班族/工作者（项目/部门标签 / 会议交付 OKR priority+dueDate /
 *          批量导入 / 工作日每日站会 daily）
 * ========================================================================== */

test('上班族：批量入库（≤20）—— repo.createTasks 落库语义 + 逐条 validate 等价路由校验', async () => {
	resetDb();
	const repo = new JsonRepo();

	// 空批次 → []（routes/tasks.ts 对空数组直接 400；repo 层返回空）
	assert.deepEqual(await repo.createTasks('local', []), []);

	// 一次导入 20 条（BATCH_MAX 上限）会议/交付/OKR 任务
	const batch: Task[] = Array.from({ length: 20 }, (_, i) =>
		makeOnceTask(`work-${i}`, `会议/交付 #${i}`, {
			priority: (['low', 'medium', 'high'] as const)[i % 3],
			dueDate: beijingDayOffset(i),
		}),
	);
	const created = await repo.createTasks('local', batch);
	assert.equal(created.length, 20);
	assert.equal((await repo.listTasks('local')).length, 20, '20 条应全部落库');
	assert.equal(new Set(created.map((t) => t.id)).size, 20, 'id 唯一');

	// 逐条 validate（与 routes/tasks.ts batch forEach 同款函数）：全 20 条合法 → combineErrors 为 null
	const tags: Tag[] = [];
	const perItem = batch.map((item) =>
		combineErrors([
			checkTitle(item.title),
			item.description !== undefined ? checkDescription(item.description) : null,
			checkPriority(item.priority),
			item.dueDate !== undefined ? checkDueDate(item.dueDate) : null,
			item.tagIds !== undefined ? checkTagIds(item.tagIds, tags) : null,
			checkRecurrence(item.recurrence),
		]),
	);
	assert.equal(
		perItem.every((e) => e === null),
		true,
		'20 条应全部通过校验',
	);
	// 路由层把任一非 null 拼成「第 N 条：…」整体 400；此处演示第 3 条非法时的定位
	perItem[2] = checkTitle(''); // 模拟第 3 条标题为空
	const errors: string[] = [];
	perItem.forEach((e, idx) => {
		if (e) errors.push(`第 ${idx + 1} 条：${e}`);
	});
	assert.equal(errors.length, 1);
	assert.match(errors[0], /^第 3 条：/, '批量错误应指明第几条（路由 400 文案）');
});

test('上班族：项目/部门标签 + 会议/交付/OKR 任务（priority + dueDate + tag 级联删除）', async () => {
	resetDb();
	const repo = new JsonRepo();

	// 标签=项目/部门
	await repo.createTag('local', makeTag('proj-a', '项目A', '#00ff00'));
	await repo.createTag('local', makeTag('dept-rd', '研发部'));

	// 会议（今日）、交付（带 dueDate+high）、OKR（无 dueDate）
	await repo.createTask(
		'local',
		makeOnceTask('work-standup-report', '季度 OKR 复盘', { tagIds: ['proj-a', 'dept-rd'] }),
	);
	await repo.createTask(
		'local',
		makeOnceTask('work-deliver', '交付 v2.1 上线包', {
			priority: 'high',
			dueDate: beijingDayOffset(2),
			tagIds: ['proj-a'],
		}),
	);
	await repo.createTask(
		'local',
		makeOnceTask('work-meeting', '需求评审会', { tagIds: ['dept-rd'] }),
	);

	// 按标签筛选（routes/tasks.ts?tagId= 的等价逻辑）：项目A → 2 条
	const all = await repo.listTasks('local');
	assert.equal(all.filter((t) => t.tagIds.includes('proj-a')).length, 2);
	assert.equal(all.filter((t) => t.tagIds.includes('dept-rd')).length, 2);

	// 级联删除：删「项目A」标签 → 所有任务 tagIds 剔除该 id，其它标签保留
	assert.equal(await repo.deleteTag('local', 'proj-a'), true);
	const afterDel = await repo.listTasks('local');
	assert.equal(
		afterDel.every((t) => !t.tagIds.includes('proj-a')),
		true,
		'级联：项目A 从所有任务剔除',
	);
	assert.ok(
		afterDel.find((t) => t.id === 'work-standup-report')!.tagIds.includes('dept-rd'),
		'研发部标签保留',
	);
	assert.equal((await repo.listTags('local')).length, 1, '只剩研发部');

	// 删不存在的标签 → false（路由先预检 → 404）
	assert.equal(await repo.deleteTag('local', 'proj-a'), false);
});

test('上班族：工作日每日站会 daily 打卡 + 防御纵深（updateTask 忽略每日任务的 completed）', async () => {
	resetDb();
	const repo = new JsonRepo();

	const standup = makeDailyTask('work-standup', '每日站会同步');
	db.tasks.push(standup as Task);

	// 打勾 → doneToday/streak=1
	const r1 = await repo.setDailyCompletion('local', 'work-standup', true);
	assert.equal(r1.status, 'ok');
	assert.equal(r1.task!.doneToday, true);
	assert.equal(r1.task!.streak, 1);

	// 倒灌防御纵深：客户端把派生 completed=true 又回传 false，updateTask 应忽略（不写列）
	const upd = await repo.updateTask('local', 'work-standup', { completed: false });
	assert.ok(upd);
	assert.equal(upd!.completed, true, '每日任务：updateTask 忽略 fields.completed，仍取派生值');
	assert.equal(
		(db.tasks.find((t) => t.id === 'work-standup') as any).completed,
		false,
		'completed 列恒 false',
	);

	// 取消今日打卡 → streak 归 0
	const r2 = await repo.setDailyCompletion('local', 'work-standup', false);
	assert.equal(r2.task!.doneToday, false);
	assert.equal(r2.task!.streak, 0);
});

/* ==========================================================================
 * 画像三：自由工作者（多客户任务 / 标签=客户+业务线 / 每月报税表达不了）
 * ========================================================================== */

test('自由工作者：多客户任务只能靠标签硬凑（客户维度无一等公民字段）', async () => {
	resetDb();
	const repo = new JsonRepo();

	// 标签同时承载「客户」与「业务线」两种语义——Tag 无 type/kind 字段可区分
	await repo.createTag('local', makeTag('client-jia', '客户甲'));
	await repo.createTag('local', makeTag('client-yi', '客户乙'));
	await repo.createTag('local', makeTag('biz-design', '业务线-设计'));

	await repo.createTask(
		'local',
		makeOnceTask('fl-jia-1', '客户甲：官网首页设计', { tagIds: ['client-jia', 'biz-design'] }),
	);
	await repo.createTask(
		'local',
		makeOnceTask('fl-jia-2', '客户甲：品牌 VI 延展', { tagIds: ['client-jia'] }),
	);
	await repo.createTask(
		'local',
		makeOnceTask('fl-yi-1', '客户乙：小程序原型', { tagIds: ['client-yi', 'biz-design'] }),
	);

	const all = await repo.listTasks('local');
	// 唯一的「按客户切分」手段 = tagIds.includes(客户标签 id)
	assert.equal(all.filter((t) => t.tagIds.includes('client-jia')).length, 2, '客户甲 2 条');
	assert.equal(all.filter((t) => t.tagIds.includes('client-yi')).length, 1, '客户乙 1 条');

	// 缺口实证①：Task 无 client/customerId 一等公民字段，客户维度只能寄生在 tagIds
	const taskKeys = Object.keys(all[0]);
	assert.equal(taskKeys.includes('client'), false);
	assert.equal(taskKeys.includes('customerId'), false);
	assert.equal(taskKeys.includes('clientId'), false);

	// 缺口实证②：Tag 无 type/kind 字段，无法把「客户」标签与「业务线」标签在数据层区分，
	// 二者混在同一 tags 集合里，纯靠命名约定（"客户甲" vs "业务线-设计"）人为辨识。
	const tagKeys = Object.keys((await repo.listTags('local'))[0]);
	assert.equal(tagKeys.includes('type'), false);
	assert.equal(tagKeys.includes('kind'), false);
});

test('缺口演示：weekly/monthly recurrence 被 validate 拒绝（实证 once|daily 限制）', () => {
	// 三处契约同源，逐字一致地只允许 once|daily：
	//   ① shared 类型：export type Recurrence = 'once' | 'daily'（shared/src/index.ts:4）
	//   ② schema.sql：recurrence TEXT NOT NULL DEFAULT 'once' CHECK (recurrence IN ('once','daily'))（schema.sql:20）
	//   ③ 运行时校验：RECURRENCES = ['once','daily']（validate.ts:4），checkRecurrence 据此拦截
	assert.deepEqual([...RECURRENCES], ['once', 'daily'], 'RECURRENCES 常量只含 once|daily');

	assert.equal(checkRecurrence('once'), null);
	assert.equal(checkRecurrence('daily'), null);
	// 自由工作者/学生/上班族常见的周期诉求全部被拒（路由 → 400 recurrence must be one of 'once' | 'daily'）
	for (const bad of ['weekly', 'monthly', 'yearly', 'weekdays', 'WEEKLY', '', 'every-monday']) {
		assert.match(
			checkRecurrence(bad)!,
			/recurrence must be one of 'once' \| 'daily'/,
			`${bad || '(空)'} 应被拒绝`,
		);
	}
	// 非字符串同样拒绝
	assert.match(checkRecurrence(7)!, /recurrence must be one of/);
	assert.match(checkRecurrence(undefined)!, /recurrence must be one of/);
});

test('缺口演示：自由工作者「每月报税」无法用 recurrence 表达', async () => {
	resetDb();
	const repo = new JsonRepo();

	// 现实诉求：每月 15 日报税一次。系统只支持 once|daily：
	//  - 'monthly' 被 checkRecurrence 拒绝（上一用例已证）；
	//  - 退而用 'daily' → 语义错误：会要求「每天」打卡，且派生 streak/doneToday 逼用户天天勾；
	//  - 只能用 'once' → 无自动重复：每月都要人工重建，且 once 任务不派生任何周期字段。
	const tax = makeOnceTask('fl-tax', '本月报税（15 日前）', {
		dueDate: '2026-09-15',
		priority: 'high',
	});
	await repo.createTask('local', tax);

	const listed = (await repo.listTasks('local')).find((t) => t.id === 'fl-tax')!;
	assert.equal(listed.recurrence, 'once');
	// once 任务不派生 doneToday/streak（周期能力对 once 完全缺席 → 无法表达"每月"节奏）
	assert.equal('doneToday' in listed, false, 'once 任务无 doneToday');
	assert.equal('streak' in listed, false, 'once 任务无 streak');

	// 若强行用 daily 表达"每月"，setDailyCompletion 会把它当每日任务：今天打卡即 streak=1，
	// 但"每月一次"根本没有对应的派生口径 → 佐证 monthly 缺位是真实功能缺口。
	const wrongDaily = makeDailyTask('fl-tax-daily', '报税（错误地建成每日）');
	db.tasks.push(wrongDaily as Task);
	assert.equal(isDaily(wrongDaily), true);
	const r = await repo.setDailyCompletion('local', 'fl-tax-daily', true);
	assert.equal(r.task!.streak, 1, 'daily 只会按天累计 streak，无法表达每月节奏');
});

/* ==========================================================================
 * 横切：错误码/结局值映射 + recurrence 派生 + 覆盖边界声明
 * ========================================================================== */

test('错误码/结局值映射：repo 结局 → 路由 HTTP 状态（离线等价覆盖）', async () => {
	resetDb();
	const repo = new JsonRepo();

	// 404：update/delete 不存在的任务
	assert.equal(await repo.updateTask('local', 'ghost', { title: 'x' }), null, '→ 路由 404');
	assert.equal(await repo.deleteTask('local', 'ghost'), false, '→ 路由 404');

	// 404 / fall-through：每日打卡对不存在/非每日任务
	assert.equal(
		(await repo.setDailyCompletion('local', 'ghost', true)).status,
		'not_found',
		'→ 路由 404',
	);
	db.tasks.push(makeOnceTask('once-x', '一次性'));
	assert.equal(
		(await repo.setDailyCompletion('local', 'once-x', true)).status,
		'not_daily',
		'→ 路由 fall-through 到 updateTask',
	);

	// 409：标签重名（create 与 rename 两条路径）
	await repo.createTag('local', makeTag('t1', '客户甲'));
	assert.equal(
		(await repo.createTag('local', makeTag('t2', '客户甲'))).duplicate,
		true,
		'→ 路由 409',
	);
	await repo.createTag('local', makeTag('t3', '客户乙'));
	assert.equal(
		(await repo.updateTag('local', 't3', { name: '客户甲' })).duplicate,
		true,
		'→ 路由 409',
	);

	// 400：字段校验错误串（路由包成 { error }）
	assert.match(checkTagName('')!, /non-empty/);
	assert.match(checkTagName('x'.repeat(TAG_NAME_MAX_LENGTH + 1))!, /at most 30/);
	assert.match(checkTagColor('')!, /non-empty/);
	assert.match(
		combineErrors([checkTitle(''), checkPriority('nope')])!,
		/non-empty.*priority/,
		'combineErrors 合并多条',
	);
	assert.equal(combineErrors([null, null]), null, '全合法 → null（不报 400）');

	// 优先级白名单与 shared 契约一致
	assert.deepEqual([...PRIORITIES], ['low', 'medium', 'high']);
});

test('recurrence 派生：once 逐字节不含派生键，daily 才派生 completed/doneToday/streak', async () => {
	resetDb();
	const repo = new JsonRepo();

	db.tasks.push(makeOnceTask('o1', '一次性'));
	db.tasks.push(makeDailyTask('d1', '每日'));

	const list = await repo.listTasks('local');
	const once = list.find((t) => t.id === 'o1')!;
	const daily = list.find((t) => t.id === 'd1')!;

	assert.equal(once.recurrence, 'once');
	assert.equal('doneToday' in once, false, 'once 不含 doneToday');
	assert.equal('streak' in once, false, 'once 不含 streak');

	assert.equal(daily.recurrence, 'daily');
	assert.equal(daily.doneToday, false, 'daily 派生 doneToday');
	assert.equal(daily.streak, 0, 'daily 派生 streak');
	assert.equal(daily.completed, false, 'daily completed 为派生只读量');
});

test('覆盖边界声明：TodoRepo 离线契约只含 tasks/tags/auth/profile/daily；KB/chat/memory/AI 为 Postgres-only', () => {
	// JsonRepo 实现了 TodoRepo 的 tasks/tags/daily 全集（本文件所测），但**不含**任何
	// KB/chat/user_memories/AI 方法——它们由独立的 Postgres-only 模块承载：
	//   src/kb-repo.ts（知识库）、src/chat-repo.ts（陪伴 Agent 会话/消息）、src/memory-repo.ts（用户记忆）、
	//   routes/ai.ts（AI 拆解，依赖用户自带百炼 Key）。无云库时这些路由直接 503，离线不可测。
	const repo = new JsonRepo() as unknown as Record<string, unknown>;
	// 已覆盖的离线契约方法（存在）
	for (const m of [
		'listTasks',
		'createTask',
		'updateTask',
		'deleteTask',
		'createTasks',
		'listTags',
		'createTag',
		'updateTag',
		'deleteTag',
		'setDailyCompletion',
		'countRecentCompletions',
		'getProfile',
		'updateProfile',
	]) {
		assert.equal(typeof repo[m], 'function', `${m} 应在 JsonRepo 上（离线可测）`);
	}
	// Postgres-only 能力不在 JsonRepo 上（离线不覆盖，佐证边界）
	for (const absent of [
		'listKbItems',
		'createKbItem',
		'searchKb',
		'listChatSessions',
		'appendChatMessage',
		'listMemories',
		'decomposeTasks',
	]) {
		assert.equal(
			repo[absent],
			undefined,
			`${absent} 不在 JsonRepo（Postgres-only，离线不覆盖）`,
		);
	}
	// STREAK_WINDOW_DAYS 是 streak 历史窗口上限（daily.ts），离线派生同样受其约束
	assert.equal(typeof STREAK_WINDOW_DAYS, 'number');
	assert.ok(STREAK_WINDOW_DAYS > 0);
});
