import { useAuth } from '../src/composables/useAuth.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
	KbItem,
	Tag,
	Task,
	TaskCreateInput,
	TaskUpdateInput,
	UserProfile,
} from '@todo/shared';

// 画像冒烟（自由工作者）：多客户全靠标签=客户/业务线、Token 计费敏感、
// 每月报税表达不了。全离线 fetch-mock，零后端/零 DB/零网络。
import { ApiError, aiApi, chatApi, kbApi, profileApi, taskApi } from '../src/api/client.js';
import { useTasks } from '../src/composables/useTasks.js';
import { useTags } from '../src/composables/useTags.js';
import { badgeOf } from '../src/utils/kbBadge.js';
import { estimateCost, formatCny, formatTokens } from '../src/utils/tokenBudget.js';

import {
	FREELANCER_AI_PARSE,
	FREELANCER_CHAT_JSON,
	FREELANCER_KB,
	FREELANCER_PROFILE,
	FREELANCER_SESSIONS,
	FREELANCER_TAGS,
	FREELANCER_TASKS,
} from './fixtures/persona-freelancer.js';
import { fakeResponse, mockRouter } from './fixtures/helpers.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = join(HERE, '..', 'src');

/* ============ 多客户任务：客户维度只能靠标签 ============ */

test('自由者·客户标签 CRUD：建「客户Z」→ 列表追加 → 删除复位筛选', async () => {
	const clientZ = { id: 'tag-client-z', name: '客户Z', createdAt: new Date().toISOString() };
	const mock = mockRouter({
		'GET /api/tags': () => fakeResponse(200, FREELANCER_TAGS),
		'POST /api/tags': () => fakeResponse(201, clientZ),
		'DELETE /api/tags/tag-client-z': () => fakeResponse(204, undefined),
	});
	useAuth().user.value = { id: 'fixture-user', username: 'fixture' };
	const vm = useTags();
	try {
		await vm.fetchTags();
		assert.deepEqual(
			vm.tags.value.map((t) => t.name),
			['客户X', '客户Y', '自营业务', '财税'],
		);

		const created = await vm.createTag({ name: '客户Z' }); // 新客户 = 新标签，没有别的入口
		assert.deepEqual(created, clientZ);
		assert.equal(vm.tags.value.length, FREELANCER_TAGS.length + 1);

		vm.setActiveTag('tag-client-z');
		await vm.removeTag('tag-client-z'); // 客户流失 → 删标签
		assert.equal(vm.activeTagId.value, undefined);
		assert.equal(
			vm.tags.value.some((t) => t.id === 'tag-client-z'),
			false,
		);
	} finally {
		vm.reset();
		useAuth().user.value = null;
		mock.restore();
	}
});

test('自由者·按客户过滤：GET /api/tasks?tagId=客户X + dueDate 排序，query 序列化正确', async () => {
	// mock 模拟服务端真实行为（routes/tasks.ts compareTasks dueDate asc）：返回前先排好序
	const clientX = FREELANCER_TASKS.filter((t) => t.tagIds.includes('tag-client-x')).sort((a, b) =>
		(a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999'),
	);
	const mock = mockRouter({ 'GET /api/tasks': () => fakeResponse(200, clientX) });
	try {
		const list = await taskApi.list({ tagId: 'tag-client-x', sortBy: 'dueDate', order: 'asc' });
		assert.equal(mock.calls[0].url, '/api/tasks?tagId=tag-client-x&sortBy=dueDate&order=asc');
		assert.deepEqual(
			list.map((t) => t.id),
			['task-x-copy', 'task-x-site'],
		); // +1 天 → +3 天
		assert.ok(list.every((t) => t.tagIds.includes('tag-client-x')));
	} finally {
		mock.restore();
	}
});

test('自由者·多客户混排视图：fetchTasks 后按客户分组只能靠 tagIds（view-model 无客户概念）', async () => {
	const mock = mockRouter({ 'GET /api/tasks': () => fakeResponse(200, FREELANCER_TASKS) });
	const vm = useTasks();
	try {
		await vm.fetchTasks();
		// 前端能做的「客户维度」= 拿 tagIds 手工分组；useTasks/Task 契约里没有任何 customer 字段
		const byClient = new Map<string, Task[]>();
		for (const t of vm.tasks.value) {
			for (const tagId of t.tagIds) {
				byClient.set(tagId, [...(byClient.get(tagId) ?? []), t]);
			}
		}
		assert.equal(byClient.get('tag-client-x')?.length, 2);
		assert.equal(byClient.get('tag-client-y')?.length, 1);
		assert.equal(byClient.get('tag-tax')?.length, 1);
		assert.equal('customer' in vm.tasks.value[0], false);
		assert.equal('clientId' in vm.tasks.value[0], false);
	} finally {
		vm.reset();
		useAuth().user.value = null;
		mock.restore();
	}
});

test('自由者·改派客户（改 tagIds）：PATCH 乐观更新成功回写；405/404 类错误回滚', async () => {
	const moved = { ...FREELANCER_TASKS[3], tagIds: ['tag-client-y'] }; // 自营物料改挂客户Y
	const mock = mockRouter({
		'GET /api/tasks': () => fakeResponse(200, FREELANCER_TASKS),
		'PATCH /api/tasks/task-brand': () => fakeResponse(200, moved),
		'PATCH /api/tasks/task-tax': () => fakeResponse(404, { error: 'task not found: task-tax' }),
	});
	const vm = useTasks();
	try {
		await vm.fetchTasks();
		const updated = await vm.updateTask('task-brand', { tagIds: ['tag-client-y'] });
		assert.deepEqual(mock.calls[1].body, { tagIds: ['tag-client-y'] });
		assert.deepEqual(updated.tagIds, ['tag-client-y']);
		assert.deepEqual(vm.tasks.value.find((t) => t.id === 'task-brand')?.tagIds, [
			'tag-client-y',
		]);

		await assert.rejects(() => vm.updateTask('task-tax', { tagIds: [] }), ApiError);
		// 回滚：报税任务的标签恢复快照值
		assert.deepEqual(vm.tasks.value.find((t) => t.id === 'task-tax')?.tagIds, ['tag-tax']);
	} finally {
		vm.reset();
		useAuth().user.value = null;
		mock.restore();
	}
});

test('自由者·缺口：契约里没有任何客户维度字段——Task/Tag 键集白名单断言', () => {
	// 全仓无 persona/客户概念的直接证据：逐键核对契约对象的键集，
	// customer/client/company/project/业务线 一律不存在，客户维度只能靠 tagIds 凑
	const taskKeys = new Set(Object.keys(FREELANCER_TASKS[0]));
	const tagKeys = new Set(Object.keys(FREELANCER_TAGS[0]));
	for (const forbidden of [
		'customer',
		'clientId',
		'company',
		'project',
		'businessLine',
		'persona',
		'role',
		'occupation',
	]) {
		assert.equal(taskKeys.has(forbidden), false, `Task 不应有 ${forbidden}`);
		assert.equal(tagKeys.has(forbidden), false, `Tag 不应有 ${forbidden}`);
	}
	// Tag 契约键集固定：id/name/color?/createdAt —— 连「标签类型」都表达不了（客户标签 vs 科目标签无差别）
	for (const k of tagKeys)
		assert.ok(['id', 'name', 'color', 'createdAt'].includes(k), `Tag 意外键 ${k}`);
	// 客户X 任务同时挂两个客户标签也不会有任何校验/语义区分——只是字符串数组
	const multi: TaskCreateInput = {
		title: '两客户联席会',
		tagIds: ['tag-client-x', 'tag-client-y'],
	};
	assert.equal(Array.isArray(multi.tagIds), true);
});

/* ============ 知识库：客户资料 ============ */

test('自由者·KB 客户资料：list 解包、检索 q 编码、批量入库 deduped 计数', async () => {
	const mock = mockRouter({
		'GET /api/kb/items': () => fakeResponse(200, { items: FREELANCER_KB }),
		'POST /api/kb/items/batch': () =>
			fakeResponse(201, { items: [FREELANCER_KB[0]], deduped: 1 }),
	});
	try {
		assert.deepEqual(await kbApi.list(), FREELANCER_KB);
		await kbApi.list('合同 尾款');
		assert.equal(mock.calls[1].url, `/api/kb/items?q=${encodeURIComponent('合同 尾款')}`);

		const result = await kbApi.createBatch([
			{
				title: '客户X 合同要点',
				content: FREELANCER_KB[0].content,
				source: 'note',
				sourceRef: 'contract-x.md',
			},
			{
				title: '客户X 合同要点',
				content: FREELANCER_KB[0].content,
				source: 'note',
				sourceRef: 'contract-x.md',
			},
		]);
		assert.equal(result.items.length, 1);
		assert.equal(result.deduped, 1); // 重复塞同一条合同 → deduped 告知
	} finally {
		mock.restore();
	}
});

test('自由者·KB 徽章：contract-x.md→Markdown、无 sourceRef→回落手写笔记、png→识图入库', () => {
	assert.deepEqual(badgeOf(FREELANCER_KB[0]), { label: 'Markdown 📝', cls: 'kb-src--md' });
	assert.deepEqual(badgeOf(FREELANCER_KB[1]), { label: '手写笔记 📝', cls: 'kb-src--note' }); // 无 sourceRef 回落
	assert.deepEqual(badgeOf(FREELANCER_KB[2]), { label: '识图入库 🖼️', cls: 'kb-src--image' }); // 非 note 源走 sourceMeta
});

/* ============ Token 计费敏感 ============ */

test('自由者·本月 AI 账单：ChatJsonReply.usage → estimateCost 精确档换算 → formatCny 展示', async () => {
	const mock = mockRouter({
		'POST /api/chat/send': () => fakeResponse(200, FREELANCER_CHAT_JSON),
	});
	try {
		const res = await chatApi.sendSSE({ message: '这个月军师花了多少钱？' });
		const reply = (await res.json()) as typeof FREELANCER_CHAT_JSON;
		assert.deepEqual(reply.usage, FREELANCER_CHAT_JSON.usage);
		assert.equal(reply.usage.model, 'qwen-plus'); // C10-1：done 帧/JSON 模式 usage 内置末轮模型

		// 换算：32000 in + 4800 out @ qwen-plus = 32×0.0008 + 4.8×0.002 = 0.0352
		const e = estimateCost(
			reply.usage.prompt_tokens,
			reply.usage.completion_tokens,
			reply.usage.model,
		);
		assert.equal(e.estimated, false);
		assert.equal(e.cny, 0.0352);
		assert.equal(formatCny(e.cny), '¥0.0352');
		assert.equal(formatTokens(reply.usage.prompt_tokens), '32.0k');
		assert.equal(formatTokens(reply.usage.completion_tokens), '4.8k');
	} finally {
		mock.restore();
	}
});

test('自由者·省钱档对比：qwen-flash 比 qwen-max 便宜一个数量级；未知模型保守兜底且标估算', () => {
	const flash = estimateCost(32_000, 4_800, 'qwen-flash');
	const max = estimateCost(32_000, 4_800, 'qwen-max');
	assert.equal(flash.cny, 0.012); // 32×0.00015 + 4.8×0.0015
	assert.equal(max.cny, 0.12288); // 32×0.0024 + 4.8×0.0096
	assert.ok(max.cny / flash.cny > 10);
	assert.equal(flash.estimated, false);

	const unknown = estimateCost(1000, 1000, 'gpt-somewhere');
	assert.equal(unknown.model, 'qwen-max（兜底档）');
	assert.equal(unknown.estimated, true); // 计费敏感的 freelancer 必须看到「估算」标注
	assert.equal(formatCny(unknown.cny), '¥0.0120');
});

test('自由者·无钥匙 402：sendSSE 流前错误透传 AI_KEY_REQUIRED 业务码', async () => {
	const mock = mockRouter({
		'POST /api/chat/send': () =>
			fakeResponse(402, { error: '还没配军师钥匙', code: 'AI_KEY_REQUIRED' }),
	});
	try {
		await assert.rejects(
			() => chatApi.sendSSE({ message: '帮我对账' }),
			(err: unknown) => {
				assert.ok(err instanceof ApiError);
				assert.equal(err.status, 402);
				assert.equal(err.code, 'AI_KEY_REQUIRED');
				return true;
			},
		);
	} finally {
		mock.restore();
	}
});

/* ============ 个人信息：身份只能塞自由文本 ============ */

test('自由者·profile：GET /api/profile 回 UserProfile，aiKey 只回掩码不回明文', async () => {
	const mock = mockRouter({ 'GET /api/profile': () => fakeResponse(200, FREELANCER_PROFILE) });
	try {
		const profile = await profileApi.get();
		assert.deepEqual(profile, FREELANCER_PROFILE);
		assert.equal(mock.calls[0].url, '/api/profile');
		assert.equal(profile.aiKey.configured, true);
		assert.match(profile.aiKey.masked!, /^sk-.*\*+.*$/); // 掩码形态，永不含明文
		assert.equal('apiKey' in profile.aiKey, false);
	} finally {
		mock.restore();
	}
});

test('自由者·缺口：UserProfile 无 occupation/persona——「自由职业」身份只能写进 displayName/motto', () => {
	const keys = new Set(Object.keys(FREELANCER_PROFILE));
	assert.deepEqual([...keys].sort(), ['aiKey', 'displayName', 'hasAvatar', 'motto']); // 契约键集固定
	for (const forbidden of ['occupation', 'persona', 'role', 'profession', 'industry']) {
		assert.equal(keys.has(forbidden), false, `UserProfile 不应有 ${forbidden}`);
	}
	// 身份表达现场：自由职业信息全在自由文本里，系统无法据此差异化任何行为
	assert.ok(FREELANCER_PROFILE.displayName!.includes('自由撰稿人'));
	const patch: UserProfile = { ...FREELANCER_PROFILE, motto: '接单度日，报税要命（每月）' };
	assert.equal(typeof patch.motto, 'string');
});

/* ============ 缺口演示：每月报税表达不了 ============ */

test('自由者·缺口：「每月报税」没有 monthly——枚举全域仅 once|daily，只能一次性任务手动续', () => {
	// 1) 类型源头：shared 的 Recurrence 仅两档，monthly/bimonthly/yearly 均不存在
	const sharedSrc = readFileSync(join(SRC_DIR, '..', '..', 'shared', 'src', 'index.ts'), 'utf8');
	const m = sharedSrc.match(/export type Recurrence = ([^;]+);/);
	assert.ok(m);
	const options = m[1].split('|').map((s) => s.trim().replace(/'/g, ''));
	assert.deepEqual(options.sort(), ['daily', 'once']);
	for (const wanted of ['monthly', 'weekly', 'yearly', 'cron']) {
		assert.equal(options.includes(wanted), false, `${wanted} 不应存在`);
	}

	// 2) 更新也改不了重复类型：TaskUpdateInput 键集不含 recurrence（创建后不可编辑，shared 注释明说）
	const taxPatch: TaskUpdateInput = { title: '本月报税（已交）', completed: true };
	for (const k of Object.keys(taxPatch)) {
		assert.ok(
			['title', 'description', 'completed', 'priority', 'dueDate', 'tagIds'].includes(k),
		);
	}
	assert.equal('recurrence' in taxPatch, false);

	// 3) 后果现场：报税任务只能建成 once + dueDate，下个月得手动再建一条
	const tax = FREELANCER_TASKS.find((t) => t.id === 'task-tax')!;
	assert.equal(tax.recurrence, 'once');
	assert.match(tax.dueDate!, /^\d{4}-\d{2}-\d{2}$/);
	assert.equal('doneToday' in tax, false); // once 任务无打卡/streak 概念

	// 4) 类型系统拒绝 monthly（编译期证据）：
	// @ts-expect-error recurrence 仅 once|daily，'monthly' 不可赋值
	const bad: TaskCreateInput = { title: '每月报税', recurrence: 'monthly' };
	assert.equal(bad.recurrence, 'monthly'); // 运行时无人拦截——只剩后端 checkRecurrence 400 一道防线
});

test('自由者·报税备料入库：AI 拆解结果形状 + KB 单条创建 201 回全量 KbItem', async () => {
	const created = FREELANCER_KB[1]; // 报价单模板
	const mock = mockRouter({
		'POST /api/ai/parse-text': () => fakeResponse(200, FREELANCER_AI_PARSE),
		'POST /api/kb/items': () => fakeResponse(201, created),
	});
	try {
		const parsed = await aiApi.parseText({
			text: '给客户X发报价单，顺便把发票理一理，月底要报税',
		});
		assert.equal(parsed.items.length, 2);
		assert.equal(parsed.dropped, 2); // 报税这类「每月」诉求拆不出重复任务，只能拆成一次性条目
		assert.equal(parsed.items[1].title, '整理本月发票');
		assert.equal('recurrence' in parsed.items[1], false); // AiDraftTask 无 recurrence

		const item: KbItem = await kbApi.create({
			title: '报价单模板',
			content: created.content,
			source: 'note',
		});
		assert.deepEqual(item, created);
		assert.equal(item.createdAt !== undefined, true);
		assert.equal(mock.calls[1].url, '/api/kb/items');
	} finally {
		mock.restore();
	}
});

test('自由者·会话列表形状：title/summary 可为 null，msgCount/lastActiveAt 必有', async () => {
	const mock = mockRouter({
		'GET /api/chat/sessions': () => fakeResponse(200, FREELANCER_SESSIONS),
	});
	try {
		const sessions = await chatApi.listSessions();
		assert.deepEqual(sessions, FREELANCER_SESSIONS);
		for (const s of sessions) {
			assert.equal(typeof s.id, 'string');
			assert.equal(typeof s.msgCount, 'number');
			assert.ok(Number.isFinite(Date.parse(s.lastActiveAt)));
			assert.ok(s.title === null || typeof s.title === 'string');
			assert.ok(s.summary === null || typeof s.summary === 'string');
		}
		// 标签夹具 sanity：客户标签无「类型」字段，与任何普通标签同构
		const t: Tag = FREELANCER_TAGS[0];
		assert.deepEqual(Object.keys(t).sort(), ['color', 'createdAt', 'id', 'name']);
	} finally {
		mock.restore();
	}
});
