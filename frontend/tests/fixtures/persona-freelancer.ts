import type { AiParseResult, ChatJsonReply, ChatSession } from '../../src/api/client.js';
import type { KbItem, Tag, Task, UserProfile } from '@todo/shared';
import { daysFromNow, hoursAgoIso, kbItem, onceTask, tag } from './helpers.js';

/**
 * 画像三：自由工作者（多客户任务全靠标签=客户/业务线；Token 计费敏感）。
 * 契约缺口（本夹具刻意演示）：
 * - Task/TaskCreateInput/TaskUpdateInput/Tag/KbItem 均无 customer/client/project 字段，客户维度只能靠标签凑；
 * - recurrence 仅 once|daily，「每月报税」表达不了（无 monthly，只能建一次性任务手动续）；
 * - UserProfile 无 occupation/role/persona 字段，「自由职业」身份只能塞进 displayName/motto 自由文本。
 */

export const FREELANCER_TAGS: Tag[] = [
	tag({ id: 'tag-client-x', name: '客户X', color: '#ff3b3b' }),
	tag({ id: 'tag-client-y', name: '客户Y', color: '#2979ff' }),
	tag({ id: 'tag-self', name: '自营业务' }),
	tag({ id: 'tag-tax', name: '财税' }),
];

export const FREELANCER_TASKS: Task[] = [
	onceTask({
		id: 'task-x-site',
		title: '客户X 官网改版',
		priority: 'high',
		dueDate: daysFromNow(3),
		tagIds: ['tag-client-x'],
	}),
	onceTask({
		id: 'task-x-copy',
		title: '客户X 文案二稿',
		priority: 'medium',
		dueDate: daysFromNow(1),
		tagIds: ['tag-client-x'],
	}),
	onceTask({
		id: 'task-y-audit',
		title: '客户Y 年度审计配合',
		priority: 'medium',
		dueDate: daysFromNow(7),
		tagIds: ['tag-client-y'],
	}),
	onceTask({ id: 'task-brand', title: '自营品牌物料', priority: 'low', tagIds: ['tag-self'] }),
	// 缺口现场：每月报税只能建成一次性任务 + 截止日；没有 monthly，下个月得手动再建一条
	onceTask({
		id: 'task-tax',
		title: '本月报税',
		priority: 'high',
		dueDate: daysFromNow(5),
		tagIds: ['tag-tax'],
	}),
];

/** AI 军师拆解自由职业者碎碎念（parse-text 契约形状） */
export const FREELANCER_AI_PARSE: AiParseResult = {
	items: [
		{ title: '给客户X发报价单', priority: 'high', dueDate: daysFromNow(1) },
		{ title: '整理本月发票', description: '报税前备料', priority: 'medium' },
	],
	reply: '报价单今天发出去，发票攒到月底一起理。',
	dropped: 2,
};

export const FREELANCER_KB: KbItem[] = [
	kbItem({
		id: 'kb-f1',
		title: '客户X 合同要点',
		content: '交付分三期，尾款验收后 15 个工作日',
		source: 'note',
		sourceRef: 'contract-x.md',
	}),
	kbItem({
		id: 'kb-f2',
		title: '报价单模板',
		content: '人天单价 × 预估人天 + 10% 风险缓冲',
		source: 'note',
	}), // 无 sourceRef → 徽章回落 note
	kbItem({
		id: 'kb-f3',
		title: '客户Y 品牌手册',
		content: '主色 #2979ff，字体思源黑体',
		source: 'image',
		sourceRef: 'brand-y.png',
	}),
];

/** JSON 模式（AGENT_STREAM=off）整段回复：routes/chat.ts L342-346 形状（usage 内置 model） */
export const FREELANCER_CHAT_JSON: ChatJsonReply = {
	sessionId: 'sess-f-1',
	reply: '本月 token 花销集中在客户X 的文案迭代，建议换 qwen-flash 档。',
	toolTrace: [{ name: 'list_tasks', ok: true, brief: '5 条未完成' }],
	usage: { prompt_tokens: 32_000, completion_tokens: 4_800, model: 'qwen-plus' },
};

export const FREELANCER_SESSIONS: ChatSession[] = [
	{
		id: 'sess-f-1',
		title: '这个月军师花了多少钱',
		summary: null,
		msgCount: 2,
		lastActiveAt: hoursAgoIso(1),
	},
];

/** 个人信息（UserProfile 契约：displayName/motto/hasAvatar/aiKey，无任何职业字段） */
export const FREELANCER_PROFILE: UserProfile = {
	displayName: '自由撰稿人老K', // 「自由职业」身份只能塞进自由文本
	motto: '接单度日，报税要命',
	hasAvatar: false,
	aiKey: { configured: true, masked: 'sk-1****abcd' },
};
