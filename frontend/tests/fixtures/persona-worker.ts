import type {
	AiParseResult,
	CarePayload,
	ChatMessage,
	ChatSession,
	SessionUsage,
} from '../../src/api/client.js';
import type { KbItem, Tag, Task } from '@todo/shared';
import { dailyTask, daysFromNow, hoursAgoIso, kbItem, onceTask, tag } from './helpers.js';

/**
 * 画像二：工作者/上班族（会议 / 交付 / OKR；优先级+截止日；工作日 daily 站会；标签=项目）。
 * 注意：全仓无 persona/role/occupation 概念，「上班族画像」只能由标签+优先级+截止日的使用模式凑出来。
 */

export const WORKER_TAGS: Tag[] = [
	tag({ id: 'tag-proj-a', name: '项目A', color: '#ffd700' }),
	tag({ id: 'tag-proj-b', name: '项目B', color: '#ff6ec7' }),
	tag({ id: 'tag-okr', name: 'OKR' }),
];

export const WORKER_TASKS: Task[] = [
	onceTask({
		id: 'task-deliver',
		title: 'Q3 交付评审材料',
		priority: 'high',
		dueDate: daysFromNow(2),
		tagIds: ['tag-proj-a'],
		createdAt: hoursAgoIso(5),
	}),
	onceTask({
		id: 'task-meeting',
		title: '周会纪要整理',
		priority: 'low',
		dueDate: daysFromNow(0), // 今天截止 → 不算逾期（isOverdueTask 要求 dueDate < today）
		tagIds: ['tag-proj-a'],
		createdAt: hoursAgoIso(3),
	}),
	onceTask({
		id: 'task-okr',
		title: 'OKR 季度对齐',
		priority: 'medium',
		dueDate: daysFromNow(-1), // 昨天截止未完成 → 逾期，displayTasks 应置顶
		tagIds: ['tag-okr'],
		createdAt: hoursAgoIso(9),
	}),
	onceTask({
		id: 'task-b',
		title: '项目B 需求梳理',
		tagIds: ['tag-proj-b'],
		createdAt: hoursAgoIso(2),
	}), // 无 dueDate：dueDate 排序恒末尾
	// 「工作日每日站会」只能建成 daily —— 缺口：周末也会出现在列表里（recurrence 仅 once|daily）
	dailyTask({
		id: 'task-standup',
		title: '每日站会 9:30',
		tagIds: ['tag-proj-a'],
		doneToday: true,
		streak: 22,
	}),
];

/** AI 军师拆解会议纪要（parse-text 契约形状） */
export const WORKER_AI_PARSE: AiParseResult = {
	items: [
		{
			title: '整理客户反馈清单',
			description: '来自会议纪要第 2 条',
			priority: 'high',
			dueDate: daysFromNow(1),
		},
		{ title: '预约会议室复盘', priority: 'low' },
	],
	reply: '纪要里藏了两个可执行项，第一条建议今天内派掉。',
	dropped: 0,
};

export const WORKER_SESSIONS: ChatSession[] = [
	{
		id: 'sess-w-1',
		title: '排优先级',
		summary: '按截止日+影响面重排本周任务',
		msgCount: 3,
		lastActiveAt: hoursAgoIso(2),
	},
];

/** 后端 GET /api/chat/sessions 若回 snake_case（last_active_at），listSessions 应防御性归一 */
export const WORKER_SESSIONS_SNAKE = [
	{ id: 'sess-w-2', title: null, summary: null, msgCount: 1, last_active_at: hoursAgoIso(6) },
];

export const WORKER_MESSAGES: ChatMessage[] = [
	{
		id: 'msg-w1',
		sessionId: 'sess-w-1',
		role: 'user',
		content: '这周任务太多，帮我排个优先级',
		toolCalls: null,
		tokensIn: null,
		tokensOut: null,
		createdAt: hoursAgoIso(2),
	},
	{
		id: 'msg-w2',
		sessionId: 'sess-w-1',
		role: 'tool',
		// tool 行：工具名藏在 content 的 JSON 里（后端从不回 toolName 字段，ChatPanel 自行解析）
		content: JSON.stringify({ name: 'list_tasks', ok: true, brief: '拉到 5 条未完成' }),
		toolCalls: null,
		tokensIn: null,
		tokensOut: null,
		createdAt: hoursAgoIso(2),
	},
	{
		id: 'msg-w3',
		sessionId: 'sess-w-1',
		role: 'assistant',
		content: '先做 OKR 对齐（已逾期），再啃交付材料。',
		toolCalls: null,
		tokensIn: 2100,
		tokensOut: 480,
		createdAt: hoursAgoIso(2),
	},
];

/** 会话累计用量（chat-repo sumUsage：tokensIn/tokensOut 整数） */
export const WORKER_USAGE: SessionUsage = { tokensIn: 2100, tokensOut: 480 };

export const WORKER_KB: KbItem[] = [
	kbItem({
		id: 'kb-w1',
		title: 'OKR 撰写模板',
		content: 'O 定方向，KR 必须可度量……',
		source: 'note',
		sourceRef: 'okr-template.docx',
	}),
	kbItem({
		id: 'kb-w2',
		title: '交付评审 checklist',
		content: '一次通过率、回滚预案、监控告警',
		source: 'task',
		sourceRef: 'task-deliver',
	}),
];

export const WORKER_CARE: CarePayload = {
	message: 'OKR 对齐已经逾期 1 天，今天还有 2 件事等着，先干掉最小的那个？',
	stats: { overdue: 1, today: 2, doneWeek: 8 },
	generatedAt: hoursAgoIso(1),
};
