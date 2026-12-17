import type { AiParseResult, CarePayload, ChatMessage, ChatSession } from '../../src/api/client.js';
import type { KbItem, Tag, Task, UserMemory } from '@todo/shared';
import { dailyTask, daysFromNow, hoursAgoIso, kbItem, onceTask, tag } from './helpers.js';

/**
 * 画像一：学生（课程 / 考试 / 作业；每日背单词 daily+streak；标签=科目；KB=课程笔记/论文）。
 * 所有形状逐字对齐真实契约，绝不臆造字段。
 */

export const STUDENT_TAGS: Tag[] = [
	tag({ id: 'tag-math', name: '数学', color: '#2979ff' }),
	tag({ id: 'tag-eng', name: '英语', color: '#00e676' }),
	tag({ id: 'tag-pe', name: '体育' }), // 无 color：前端 tagColorOf 按名称哈希兜底
];

export const STUDENT_TASKS: Task[] = [
	// 每日背单词：打卡前（doneToday=false, streak=6），completed 为派生量 = doneToday
	dailyTask({
		id: 'task-word',
		title: '背单词 100 个',
		tagIds: ['tag-eng'],
		doneToday: false,
		streak: 6,
	}),
	// 一次性作业：响应体逐字节不含 doneToday/streak（repo.ts toTask 契约）
	onceTask({
		id: 'task-hw',
		title: '高数作业 ch3',
		description: '习题 3.1-3.8',
		priority: 'high',
		dueDate: daysFromNow(1),
		tagIds: ['tag-math'],
	}),
	onceTask({
		id: 'task-run',
		title: '体育课 800 米',
		dueDate: daysFromNow(-1),
		tagIds: ['tag-pe'],
	}), // 逾期
];

/** 每日背单词打卡后（PATCH completed:true → 后端 setDailyCompletion 回带派生字段） */
export const STUDENT_WORD_CHECKED: Task = dailyTask({
	id: 'task-word',
	title: '背单词 100 个',
	tagIds: ['tag-eng'],
	doneToday: true,
	streak: 7,
});

export const STUDENT_KB: KbItem[] = [
	kbItem({
		id: 'kb-1',
		title: '高数笔记·中值定理',
		content: '罗尔定理：闭连续开可导端点相等 → 存在导数为零的点',
		source: 'note',
		sourceRef: '高数笔记.md',
	}),
	kbItem({
		id: 'kb-2',
		title: '毕业论文开题报告',
		content: '基于深度学习的时序预测综述……',
		source: 'pdf',
		sourceRef: '开题报告.pdf',
	}),
];

/** AI 军师 parse-text 拆解结果（routes/ai.ts L156：res.json({ items, reply, dropped })） */
export const STUDENT_AI_PARSE: AiParseResult = {
	items: [
		{ title: '复习高数 ch3', priority: 'high', dueDate: daysFromNow(2) },
		{ title: '整理英语作文模板', priority: 'medium' },
	],
	reply: '期末周节奏：先啃高数，作文模板碎片时间过一遍。',
	dropped: 1,
};

export const STUDENT_SESSIONS: ChatSession[] = [
	{
		id: 'sess-stu-1',
		title: '期末周怎么排',
		summary: null,
		msgCount: 2,
		lastActiveAt: hoursAgoIso(3),
	},
];

export const STUDENT_MESSAGES: ChatMessage[] = [
	{
		id: 'msg-1',
		sessionId: 'sess-stu-1',
		role: 'user',
		content: '期末周怎么安排复习？',
		toolCalls: null,
		tokensIn: null,
		tokensOut: null,
		createdAt: hoursAgoIso(3),
	},
	{
		id: 'msg-2',
		sessionId: 'sess-stu-1',
		role: 'assistant',
		content: '先把高数 ch3 的错题过一遍……',
		toolCalls: null,
		tokensIn: 1200,
		tokensOut: 350,
		createdAt: hoursAgoIso(3),
	},
];

/** C10-2 用户记忆（memory-repo kind 四选一；学生画像只有 fact/observation 这类，无「职业」维度） */
export const STUDENT_MEMORIES: UserMemory[] = [
	{
		id: 'mem-1',
		kind: 'fact',
		content: '用户是大三学生，主攻数学',
		confidence: 0.9,
		createdAt: hoursAgoIso(48),
	},
];

/** 主动关怀载荷（CarePayload：message + stats 三项 + generatedAt ISO） */
export const STUDENT_CARE: CarePayload = {
	message: '高数作业明天截止，800 米已经逾期一天啦，先去操场溜两圈？',
	stats: { overdue: 1, today: 2, doneWeek: 5 },
	generatedAt: hoursAgoIso(1),
};
