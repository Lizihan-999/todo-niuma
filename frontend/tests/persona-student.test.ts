import { useAuth } from '../src/composables/useAuth.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { KbCreateInput, Recurrence, TaskCreateInput } from '@todo/shared';

// 画像冒烟（学生）：API-client + view-model 层离线数据流。沿用 client.test.ts 的
// fetch-mock 范式（mock globalThis.fetch、try/finally 还原）；绝不 import .vue；
// 零后端/零 DB/零网络。响应形状全部核实自 shared/src/index.ts 与 backend routes（只读）。
import { ApiError, aiApi, chatApi, kbApi, tagApi, taskApi } from '../src/api/client.js';
import { useTasks } from '../src/composables/useTasks.js';
import { useTags } from '../src/composables/useTags.js';
import { useAiDrafts } from '../src/composables/useAiDrafts.js';
import { badgeOf } from '../src/utils/kbBadge.js';
import { tagColorOf } from '../src/utils/tagColor.js';

import {
	STUDENT_AI_PARSE,
	STUDENT_CARE,
	STUDENT_KB,
	STUDENT_MEMORIES,
	STUDENT_MESSAGES,
	STUDENT_SESSIONS,
	STUDENT_TAGS,
	STUDENT_TASKS,
	STUDENT_WORD_CHECKED,
} from './fixtures/persona-student.js';
import { fakeResponse, mockRouter } from './fixtures/helpers.js';

const HERE = dirname(fileURLToPath(import.meta.url));
/** frontend/src 绝对路径（读 TaskForm.vue 源码文本做契约断言——只读，不 import） */
const SRC_DIR = join(HERE, '..', 'src');

/* ============ 建任务：POST /api/tasks 形状 ============ */

test('学生·建每日背单词：POST body 逐字段=TaskCreateInput，201 回 Task+daily 派生键', async () => {
	const input: TaskCreateInput = {
		title: '背单词 100 个',
		tagIds: ['tag-eng'],
		recurrence: 'daily',
	};
	const created = STUDENT_TASKS[0];
	const mock = mockRouter({ 'POST /api/tasks': () => fakeResponse(201, created) });
	try {
		const result = await taskApi.create(input);
		// 请求形状：相对路径 + POST + JSON body 原样序列化（无多余字段）
		assert.equal(mock.calls.length, 1);
		assert.equal(mock.calls[0].method, 'POST');
		assert.equal(mock.calls[0].url, '/api/tasks');
		assert.deepEqual(mock.calls[0].body, input);
		// 响应形状：daily 任务三派生键齐全，completed 是派生量 = doneToday
		assert.deepEqual(result, created);
		assert.equal(result.recurrence, 'daily');
		assert.equal(result.doneToday, false);
		assert.equal(result.streak, 6);
		assert.equal(result.completed, result.doneToday);
	} finally {
		mock.restore();
	}
});

test('学生·建一次性作业：响应体逐字节不含 doneToday/streak（repo.ts toTask 契约）', async () => {
	const hw = STUDENT_TASKS[1]; // 高数作业 ch3
	const mock = mockRouter({ 'POST /api/tasks': () => fakeResponse(201, hw) });
	try {
		const result = await taskApi.create({
			title: hw.title,
			priority: 'high',
			dueDate: hw.dueDate,
			tagIds: ['tag-math'],
		});
		assert.equal(result.recurrence, 'once');
		assert.equal('doneToday' in result, false);
		assert.equal('streak' in result, false);
		assert.deepEqual(Object.keys(result).sort(), [
			'completed',
			'createdAt',
			'description',
			'dueDate',
			'id',
			'priority',
			'recurrence',
			'tagIds',
			'title',
			'updatedAt',
		]);
	} finally {
		mock.restore();
	}
});

test('学生·每日打卡：PATCH completed:true → 响应回带 doneToday=true、streak 6→7', async () => {
	const mock = mockRouter({
		'PATCH /api/tasks/task-word': () => fakeResponse(200, STUDENT_WORD_CHECKED),
	});
	try {
		const updated = await taskApi.update('task-word', { completed: true });
		assert.deepEqual(mock.calls[0].body, { completed: true });
		assert.equal(mock.calls[0].url, '/api/tasks/task-word');
		// streak 展示形状：打卡前 6 → 打卡后 7，doneToday 翻真，completed 跟随派生
		assert.equal(updated.doneToday, true);
		assert.equal(updated.streak, 7);
		assert.equal(updated.completed, true);
		assert.equal(updated.recurrence, 'daily');
	} finally {
		mock.restore();
	}
});

/* ============ 列表 + 筛选 + 排序：GET /api/tasks?… ============ */

test('学生·列表筛选：tagId+completed+sortBy+order 序列化为约定 query；空 query 无 ?', async () => {
	const mock = mockRouter({ 'GET /api/tasks': () => fakeResponse(200, STUDENT_TASKS) });
	try {
		const list = await taskApi.list({
			tagId: 'tag-eng',
			completed: false,
			sortBy: 'dueDate',
			order: 'asc',
		});
		// URLSearchParams 按 taskApi.list 的 set 顺序拼接（client.ts L108-114）
		assert.equal(
			mock.calls[0].url,
			'/api/tasks?tagId=tag-eng&completed=false&sortBy=dueDate&order=asc',
		);
		assert.deepEqual(list, STUDENT_TASKS);

		await taskApi.list();
		assert.equal(mock.calls[1].url, '/api/tasks'); // 空 query 不带 ?
	} finally {
		mock.restore();
	}
});

test('学生·view-model：fetchTasks 默认 sortBy=createdAt&order=desc，逾期任务置顶展示', async () => {
	const mock = mockRouter({ 'GET /api/tasks': () => fakeResponse(200, STUDENT_TASKS) });
	const vm = useTasks();
	try {
		await vm.fetchTasks();
		assert.equal(mock.calls[0].url, '/api/tasks?sortBy=createdAt&order=desc');
		assert.deepEqual(vm.tasks.value, STUDENT_TASKS);
		// 800 米 dueDate=昨天且未完成 → 逾期置顶；今天截止/无截止的不算逾期
		assert.equal(vm.overdueCount.value, 1);
		assert.equal(vm.displayTasks.value[0].id, 'task-run');
		assert.equal(vm.displayTasks.value.length, STUDENT_TASKS.length);
	} finally {
		mock.restore();
	}
});

test('学生·乐观更新失败回滚：PATCH 400 → tasks 还原快照且 error 透传后端文案', async () => {
	const mock = mockRouter({
		'GET /api/tasks': () => fakeResponse(200, STUDENT_TASKS),
		'PATCH /api/tasks/task-hw': () => fakeResponse(400, { error: '标题总得写点什么吧' }),
	});
	const vm = useTasks();
	try {
		await vm.fetchTasks();
		await assert.rejects(
			() => vm.updateTask('task-hw', { title: '' }),
			(err: unknown) => {
				assert.ok(err instanceof ApiError);
				assert.equal(err.status, 400);
				return true;
			},
		);
		// 回滚后标题仍是快照值，错误文案来自后端 { error }
		assert.equal(vm.tasks.value.find((t) => t.id === 'task-hw')?.title, '高数作业 ch3');
		assert.equal(vm.error.value, '标题总得写点什么吧');
	} finally {
		mock.restore();
	}
});

/* ============ 标签 CRUD（标签=科目） ============ */

test('学生·标签 CRUD：建科目/改名/删除 全链路，删除命中筛选中标签时 activeTagId 复位', async () => {
	const newTag = {
		id: 'tag-physics',
		name: '物理',
		color: '#ff6ec7',
		createdAt: new Date().toISOString(),
	};
	const mock = mockRouter({
		'GET /api/tags': () => fakeResponse(200, STUDENT_TAGS),
		'POST /api/tags': () => fakeResponse(201, newTag),
		'PATCH /api/tags/tag-math': () =>
			fakeResponse(200, { ...STUDENT_TAGS[0], name: '数学（提高班）' }),
		'DELETE /api/tags/tag-pe': () => fakeResponse(204, undefined),
	});
	useAuth().user.value = { id: 'fixture-user', username: 'fixture' };
	const vm = useTags();
	try {
		await vm.fetchTags();
		assert.deepEqual(vm.tags.value, STUDENT_TAGS);

		const created = await vm.createTag({ name: '物理', color: '#ff6ec7' });
		assert.deepEqual(mock.calls[1].body, { name: '物理', color: '#ff6ec7' });
		assert.deepEqual(created, newTag);
		assert.equal(vm.tags.value.length, STUDENT_TAGS.length + 1); // 本地追加

		// 筛选中删除：activeTagId 命中被删标签时复位（useTags.removeTag 契约）
		vm.setActiveTag('tag-pe');
		assert.equal(vm.activeTagId.value, 'tag-pe');
		await vm.removeTag('tag-pe');
		assert.equal(vm.activeTagId.value, undefined);
		assert.equal(
			vm.tags.value.some((t) => t.id === 'tag-pe'),
			false,
		);
		assert.equal(mock.calls[2].method, 'DELETE');

		// 改名走 tagApi 层契约：PATCH /api/tags/:id 回全量 Tag
		const updated = await tagApi.update('tag-math', { name: '数学（提高班）' });
		assert.equal(mock.calls[3].url, '/api/tags/tag-math');
		assert.equal(updated.id, 'tag-math');
		assert.equal(updated.name, '数学（提高班）');
	} finally {
		vm.reset();
		useAuth().user.value = null;
		mock.restore();
	}
});

test('学生·无 color 的科目标签：tagColorOf 回落孟菲斯色板且同名稳定', async () => {
	const pe = STUDENT_TAGS[2]; // 体育，无 color
	assert.equal(pe.color, undefined);
	const c = tagColorOf(pe);
	const PALETTE = ['#ffd700', '#ff6ec7', '#2979ff', '#00e676', '#ff3b3b'];
	assert.ok(PALETTE.includes(c), `哈希色 ${c} 应在色板内`);
	assert.equal(tagColorOf(pe), c); // 同名哈希稳定
	assert.equal(tagColorOf(STUDENT_TAGS[0]), '#2979ff'); // 有 color 直接用
});

/* ============ 知识库（课程笔记 / 论文） ============ */

test('学生·KB：list 解包 { items }、q 走 encodeURIComponent、单条创建与批量 deduped 形状', async () => {
	const batchResult = { items: [STUDENT_KB[1]], deduped: 1 };
	const mock = mockRouter({
		'GET /api/kb/items': () => fakeResponse(200, { items: STUDENT_KB }),
		'POST /api/kb/items': () => fakeResponse(201, STUDENT_KB[0]),
		'POST /api/kb/items/batch': () => fakeResponse(201, batchResult),
	});
	try {
		assert.deepEqual(await kbApi.list(), STUDENT_KB); // 裸解包 items
		await kbApi.list('中值定理 & 罗尔');
		assert.equal(mock.calls[1].url, `/api/kb/items?q=${encodeURIComponent('中值定理 & 罗尔')}`);

		const input: KbCreateInput = {
			title: '高数笔记·中值定理',
			content: STUDENT_KB[0].content,
			source: 'note',
			sourceRef: '高数笔记.md',
		};
		assert.deepEqual(await kbApi.create(input), STUDENT_KB[0]);
		assert.deepEqual(mock.calls[2].body, input);

		assert.deepEqual(await kbApi.createBatch([input, input]), batchResult); // 重复条目由 deduped 告知
		assert.equal(mock.calls[3].url, '/api/kb/items/batch');
	} finally {
		mock.restore();
	}
});

test('学生·KB 重复内容 409：ApiError 透传后端文案，isUnauthorized=false', async () => {
	const mock = mockRouter({
		'POST /api/kb/items': () =>
			fakeResponse(409, { error: '这条知识库里早就有了，不用反复塞（内容重复）' }),
	});
	try {
		await assert.rejects(
			() => kbApi.create({ content: '罗尔定理……', source: 'note' }),
			(err: unknown) => {
				assert.ok(err instanceof ApiError);
				assert.equal(err.status, 409);
				assert.equal(err.message, '这条知识库里早就有了，不用反复塞（内容重复）');
				assert.equal(err.isUnauthorized, false);
				return true;
			},
		);
	} finally {
		mock.restore();
	}
});

test('学生·KB 徽章：.md 笔记→Markdown 徽章、pdf 源→PDF 徽章（kbBadge 纯函数）', async () => {
	const [note, pdf] = STUDENT_KB;
	assert.deepEqual(badgeOf(note), { label: 'Markdown 📝', cls: 'kb-src--md' }); // source=note + sourceRef 扩展名 md
	assert.deepEqual(badgeOf(pdf), { label: 'PDF 导入 📄', cls: 'kb-src--pdf' }); // 非 note 源走 sourceMeta
});

/* ============ AI 军师 parse-text 拆解 ============ */

test('学生·AI 拆解：POST /api/ai/parse-text 回 { items, reply, dropped }，items 逐条=AiDraftTask', async () => {
	const mock = mockRouter({
		'POST /api/ai/parse-text': () => fakeResponse(200, STUDENT_AI_PARSE),
	});
	try {
		const result = await aiApi.parseText({ text: '期末周要复习高数还要整理作文模板' });
		assert.deepEqual(mock.calls[0].body, { text: '期末周要复习高数还要整理作文模板' });
		assert.equal(result.items.length, 2);
		assert.equal(result.reply, STUDENT_AI_PARSE.reply);
		assert.equal(result.dropped, 1);
		for (const item of result.items) {
			// AiDraftTask 契约：title/priority 必有，priority ∈ 三档，dueDate 若有必为 YYYY-MM-DD
			assert.equal(typeof item.title, 'string');
			assert.ok(['low', 'medium', 'high'].includes(item.priority));
			if (item.dueDate !== undefined) assert.match(item.dueDate, /^\d{4}-\d{2}-\d{2}$/);
		}
		assert.equal(result.readText, undefined); // parse-text 从不携带 readText（仅 parse-image 可能有）
	} finally {
		mock.restore();
	}
});

test('学生·草稿入库：非法日期/未勾选被 submittable 过滤，batch body 键集⊆TaskCreateInput', async () => {
	const mock = mockRouter({ 'POST /api/tasks/batch': () => fakeResponse(201, []) });
	const draftsVm = useAiDrafts(); // 模块级单例：用前清空，用后清空
	draftsVm.clear();
	try {
		draftsVm.load(
			[
				{
					title: '复习高数 ch3',
					priority: 'high',
					dueDate: STUDENT_AI_PARSE.items[0].dueDate,
				},
				{ title: '整理英语作文模板', priority: 'medium' },
				{ title: '日期写歪的草稿', priority: 'low', dueDate: '下周五' }, // 非法日期 → 过滤
			],
			STUDENT_AI_PARSE.reply,
			STUDENT_AI_PARSE.dropped,
		);
		draftsVm.toggleChecked(draftsVm.drafts.value[1].key); // 取消勾选 → 过滤
		assert.equal(draftsVm.submittable.value.length, 1);
		assert.equal(draftsVm.dropped.value, 1);

		const n = await draftsVm.submitChecked();
		assert.equal(n, 1);
		const body = mock.calls[0].body as { tasks: TaskCreateInput[] };
		assert.equal(body.tasks.length, 1);
		assert.equal(body.tasks[0].title, '复习高数 ch3');
		// 提交键集 ⊆ TaskCreateInput 契约（title/description/priority/dueDate），本地态 checked/key 不外泄
		for (const t of body.tasks) {
			for (const k of Object.keys(t)) {
				assert.ok(
					[
						'title',
						'description',
						'priority',
						'dueDate',
						'tagIds',
						'recurrence',
					].includes(k),
					`意外键 ${k}`,
				);
			}
		}
		assert.equal(draftsVm.drafts.value.length, 0); // 提交成功后清空
	} finally {
		draftsVm.clear();
		mock.restore();
	}
});

test('学生·缺口：AiDraftTask 无 recurrence/tagIds——「每天背单词」拆出来只能是一次性、不挂科目', () => {
	// 契约层面：AiDraftTask（shared）与批量提交映射（useAiDrafts.submitChecked）都不携带
	// recurrence/tagIds → AI 拆解无法直接产出每日任务或挂标签，学生须入库后手动 PATCH/编辑。
	const draft = STUDENT_AI_PARSE.items[0];
	assert.equal('recurrence' in draft, false);
	assert.equal('tagIds' in draft, false);

	// 源码事实（只读文本断言）：submitChecked 的映射只有 title/description/priority/dueDate 四键
	const draftsSrc = readFileSync(join(SRC_DIR, 'composables', 'useAiDrafts.ts'), 'utf8');
	assert.ok(draftsSrc.includes('title: d.title.trim()'));
	assert.ok(draftsSrc.includes('dueDate: d.dueDate'));
	assert.ok(!/recurrence:/.test(draftsSrc), '提交映射不应含 recurrence');
	assert.ok(!/tagIds:/.test(draftsSrc), '提交映射不应含 tagIds');
});

/* ============ 缺口演示：recurrence 仅 once|daily（无 weekly/monthly） ============ */

test('学生·缺口：「每周模考/每月还花呗」表达不了——枚举全域仅 once|daily，表单只有两个按钮', () => {
	// 1) 类型源头：shared 的 Recurrence 联合类型逐字仅两档
	const sharedSrc = readFileSync(join(SRC_DIR, '..', '..', 'shared', 'src', 'index.ts'), 'utf8');
	const m = sharedSrc.match(/export type Recurrence = ([^;]+);/);
	assert.ok(m, 'shared 应导出 Recurrence 类型');
	assert.deepEqual(
		m[1]
			.split('|')
			.map((s) => s.trim().replace(/'/g, ''))
			.sort(),
		['daily', 'once'],
	);

	// 2) 表单事实：TaskForm.vue 的重复类型分段控件只渲染「一次性/每日」两个按钮
	//   （只读源码文本，绝不 import .vue）
	const formSrc = readFileSync(join(SRC_DIR, 'components', 'TaskForm.vue'), 'utf8');
	const values = new Set([...formSrc.matchAll(/recurrence = '([a-z]+)'/g)].map((x) => x[1]));
	assert.deepEqual([...values].sort(), ['daily', 'once']);
	assert.ok(formSrc.includes('一次性'));
	assert.ok(formSrc.includes('每日'));
	assert.ok(!formSrc.includes('每周'));
	assert.ok(!formSrc.includes('每月'));

	// 3) 类型系统拒绝 weekly/monthly（编译期证据；tsx 运行时擦除，故用 @ts-expect-error 表达）：
	// @ts-expect-error recurrence 仅 once|daily，'weekly' 不可赋值
	const bad: TaskCreateInput = { title: '每周模考', recurrence: 'weekly' };
	assert.equal(bad.recurrence, 'weekly'); // 运行时无人拦截——只能靠类型与后端 checkRecurrence 兜底
	const legal: Recurrence = 'daily';
	assert.equal(legal, 'daily');
});

/* ============ chat 会话 / 消息 / 记忆 / 关怀 形状 ============ */

test('学生·chat：listSessions 裸数组归一、getSession 展开形状、消息 role∈三值、memories/care 契约', async () => {
	const detail = {
		...STUDENT_SESSIONS[0],
		messages: STUDENT_MESSAGES,
		usage: { tokensIn: 1200, tokensOut: 350 },
	};
	const mock = mockRouter({
		'GET /api/chat/sessions': () => fakeResponse(200, STUDENT_SESSIONS), // 后端真相：裸数组
		'GET /api/chat/sessions/sess-stu-1': () => fakeResponse(200, detail),
		'GET /api/chat/memories': () => fakeResponse(200, STUDENT_MEMORIES),
		'GET /api/chat/care': () => fakeResponse(200, { care: STUDENT_CARE }),
	});
	try {
		const sessions = await chatApi.listSessions();
		assert.deepEqual(sessions, STUDENT_SESSIONS);
		assert.equal(mock.calls[0].url, '/api/chat/sessions');

		const got = await chatApi.getSession('sess-stu-1');
		assert.deepEqual(got.messages, STUDENT_MESSAGES);
		assert.deepEqual(got.usage, { tokensIn: 1200, tokensOut: 350 });
		for (const msg of got.messages) {
			assert.ok(['user', 'assistant', 'tool'].includes(msg.role));
			assert.equal('toolName' in msg, false); // 后端从不返回 toolName（C9 契约注释）
			assert.equal(typeof msg.createdAt, 'string');
		}

		const memories = await chatApi.listMemories();
		assert.deepEqual(memories, STUDENT_MEMORIES);
		assert.ok(['fact', 'preference', 'observation', 'recap'].includes(memories[0].kind));

		const care = await chatApi.getCare();
		assert.deepEqual(care, STUDENT_CARE);
		assert.deepEqual(Object.keys(care!.stats).sort(), ['doneWeek', 'overdue', 'today']);
	} finally {
		mock.restore();
	}
});

test('学生·关怀静默降级：care:null 与非 200 异常一律吞成 null，绝不向上抛', async () => {
	const mock = mockRouter({ 'GET /api/chat/care': () => fakeResponse(200, { care: null }) });
	try {
		assert.equal(await chatApi.getCare(), null);
	} finally {
		mock.restore();
	}
	const mock2 = mockRouter({
		'GET /api/chat/care': () => fakeResponse(503, { error: '关怀今天歇工' }),
	});
	try {
		assert.equal(await chatApi.getCare(), null); // 被动增益：503 也吞成 null
	} finally {
		mock2.restore();
	}
});
