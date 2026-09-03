/**
 * 四期阶段 3：Agent 白名单工具（5 个）。
 * 每个工具 = { name, description, parameters(JSON Schema), run(args, ctx) }；
 * run 直调仓储/检索管线（不走 HTTP），返回值一律结构化对象（JSON.stringify 后作为 tool 消息喂回模型）：
 * { ok: true, summary, ...数据 } 或 { ok: false, error }（非法参数让模型照错误信息修正重试）。
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Priority, Recurrence, Task } from '@todo/shared';
import type { ChatToolDef } from '../ai/client.js';
import { embed } from '../ai/client.js';
import { hybridSearch } from '../ai/hybrid.js';
import { MemoryRepo, type MemoryKind } from '../memory-repo.js';
import type { TodoRepo } from '../repo.js';
import {
	checkDescription,
	checkDueDate,
	checkPriority,
	checkRecurrence,
	checkTitle,
	combineErrors,
} from '../validate.js';

/** 工具执行上下文：循环装配（userId/apiKey 来自路由解析，writeBudget 为循环内共享可变计数） */
export interface AgentToolContext {
	userId: string;
	repo: TodoRepo;
	apiKey: string;
	memoryRepo: MemoryRepo;
	/** write_memory 每轮会话预算（循环内计数，超限工具直接回「本轮记够了」） */
	writeBudget: { used: number; max: number };
}

/** 工具统一返回形态：ok=false 时 error 为可喂回模型的修正指引；summary 为进度帧简述 */
export interface ToolRunResult {
	ok: boolean;
	error?: string;
	summary?: string;
	[key: string]: unknown;
}

export interface AgentTool {
	name: string;
	description: string;
	/** JSON Schema（OpenAI function calling parameters 原样透传） */
	parameters: Record<string, unknown>;
	run(args: Record<string, unknown>, ctx: AgentToolContext): Promise<ToolRunResult>;
}

/** list_tasks 回给模型时 description 截断长度（防长描述撑爆上下文） */
const TASK_DESC_MAX_CHARS = 100;

/** write_memory 内容上限（字符） */
const MEMORY_CONTENT_MAX = 500;

/** read_memory 无 query 时的最近条数 */
const MEMORY_LIST_LIMIT = 10;

const MEMORY_KINDS: readonly MemoryKind[] = ['fact', 'preference', 'observation', 'recap'];

/** 记忆内容哈希（与 routes/kb.ts sha256Hex 同款：user+content_hash 唯一约束去重） */
function sha256Hex(text: string): string {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

const listTasksTool: AgentTool = {
	name: 'list_tasks',
	description: '列出主人待办清单里的任务。可选按完成状态过滤。completed 对每日任务（recurrence=daily）表示今日是否已打勾，次日自动重置为 false。',
	parameters: {
		type: 'object',
		properties: {
			completed: {
				type: 'boolean',
				description: '只返回该完成状态的任务；不传则返回全部',
			},
		},
		additionalProperties: false,
	},
	async run(args, ctx) {
		let tasks = await ctx.repo.listTasks(ctx.userId);
		if (typeof args.completed === 'boolean') {
			tasks = tasks.filter((t) => t.completed === args.completed);
		}
		const items = tasks.map((t) => {
			const item: Record<string, unknown> = {
				id: t.id,
				title: t.title,
				completed: t.completed,
				priority: t.priority,
				recurrence: t.recurrence,
			};
			if (t.dueDate !== undefined) item.dueDate = t.dueDate;
			if (t.recurrence === 'daily' && t.streak !== undefined) item.streak = t.streak;
			if (t.description !== undefined) {
				item.description =
					t.description.length > TASK_DESC_MAX_CHARS
						? `${t.description.slice(0, TASK_DESC_MAX_CHARS)}…`
						: t.description;
			}
			return item;
		});
		return { ok: true, count: items.length, tasks: items, summary: `查到 ${items.length} 条任务` };
	},
};

const createTaskTool: AgentTool = {
	name: 'create_task',
	description:
		"给主人新建一条待办任务。title 必填；priority 取 'low'|'medium'|'high'（默认 medium）；due_date 格式 YYYY-MM-DD；recurrence 取 'once'|'daily'（默认 once，daily 表示每日重复打卡型任务）。",
	parameters: {
		type: 'object',
		properties: {
			title: { type: 'string', description: '任务标题（非空，≤200 字符）' },
			description: { type: 'string', description: '任务描述（可选，≤2000 字符）' },
			priority: {
				type: 'string',
				enum: ['low', 'medium', 'high'],
				description: '优先级，默认 medium',
			},
			due_date: { type: 'string', description: '截止日期，格式 YYYY-MM-DD' },
			recurrence: {
				type: 'string',
				enum: ['once', 'daily'],
				description: '重复类型，默认 once（一次性）；daily 表示每日打卡型任务',
			},
		},
		required: ['title'],
		additionalProperties: false,
	},
	async run(args, ctx) {
		// 与 routes/tasks.ts 单条创建同款校验；非法参数返回结构化错误让模型修正
		const error = combineErrors([
			checkTitle(args.title),
			args.description !== undefined ? checkDescription(args.description) : null,
			args.priority !== undefined ? checkPriority(args.priority) : null,
			args.due_date !== undefined ? checkDueDate(args.due_date) : null,
			args.recurrence !== undefined ? checkRecurrence(args.recurrence) : null,
		]);
		if (error) return { ok: false, error: `参数不合法：${error}` };

		const now = new Date().toISOString();
		const task: Task = {
			id: randomUUID(),
			title: args.title as string,
			completed: false,
			priority: (args.priority as Priority | undefined) ?? 'medium',
			tagIds: [],
			createdAt: now,
			updatedAt: now,
			recurrence: (args.recurrence as Recurrence | undefined) ?? 'once',
		};
		if (typeof args.description === 'string') task.description = args.description;
		if (typeof args.due_date === 'string') task.dueDate = args.due_date;

		await ctx.repo.createTask(ctx.userId, task);
		const created: Record<string, unknown> = {
			id: task.id,
			title: task.title,
			priority: task.priority,
			recurrence: task.recurrence,
		};
		if (task.dueDate !== undefined) created.dueDate = task.dueDate;
		return { ok: true, task: created, summary: `已建任务「${task.title}」` };
	},
};

const searchKnowledgeTool: AgentTool = {
	name: 'search_knowledge',
	description: '在主人的个人知识库里检索相关资料（笔记/PDF 摘录等），返回按相关性排序的片段。',
	parameters: {
		type: 'object',
		properties: {
			query: { type: 'string', description: '检索关键词或问题' },
		},
		required: ['query'],
		additionalProperties: false,
	},
	async run(args, ctx) {
		const query = typeof args.query === 'string' ? args.query.trim() : '';
		if (query === '') return { ok: false, error: '参数不合法：query 得是非空字符串' };
		const hits = await hybridSearch('kb', { apiKey: ctx.apiKey, userId: ctx.userId, query });
		return {
			ok: true,
			count: hits.length,
			items: hits,
			summary: `知识库命中 ${hits.length} 条`,
		};
	},
};

const readMemoryTool: AgentTool = {
	name: 'read_memory',
	description:
		"读取关于主人的长期记忆（偏好/事实/观察）。只要主人让你查记忆/回忆/翻记录，或询问与自己相关的事实偏好，就必须调用本工具实查一次（哪怕背景资料里似乎已有相关内容，也要查最新记录，不能只凭背景资料作答）。给 query 时按相关性检索；不给 query 时返回最近 10 条。kind 含义：fact=事实、preference=偏好、observation=观察、recap=阶段回顾。",
	parameters: {
		type: 'object',
		properties: {
			query: { type: 'string', description: '可选：按内容相关性检索的关键词' },
		},
		additionalProperties: false,
	},
	async run(args, ctx) {
		const query = typeof args.query === 'string' ? args.query.trim() : '';
		if (query !== '') {
			const hits = await hybridSearch('memory', {
				apiKey: ctx.apiKey,
				userId: ctx.userId,
				query,
			});
			return {
				ok: true,
				count: hits.length,
				items: hits.map((h) => h.content),
				summary: `记忆检索命中 ${hits.length} 条`,
			};
		}
		const rows = await ctx.memoryRepo.list(ctx.userId, { limit: MEMORY_LIST_LIMIT });
		return {
			ok: true,
			count: rows.length,
			items: rows.map((m) => ({ kind: m.kind, content: m.content })),
			summary: `最近 ${rows.length} 条记忆`,
		};
	},
};

const writeMemoryTool: AgentTool = {
	name: 'write_memory',
	description:
		"把值得长期记住的信息写入主人的记忆库（≤500 字）。只要主人说「记一下/记住/帮我记下/记好」或透露自己的长期偏好、习惯、事实，就必须调用本工具真正落库，不能只在回复里口头答应。kind 取 'fact'|'preference'|'observation'|'recap'。内容重复时自动去重。每轮对话最多记 2 条。",
	parameters: {
		type: 'object',
		properties: {
			kind: {
				type: 'string',
				enum: [...MEMORY_KINDS],
				description: 'fact=事实、preference=偏好、observation=观察、recap=阶段回顾',
			},
			content: { type: 'string', description: '记忆内容（非空，≤500 字）' },
		},
		required: ['kind', 'content'],
		additionalProperties: false,
	},
	async run(args, ctx) {
		// 每轮预算优先校验（超限不计数、不写库）
		if (ctx.writeBudget.used >= ctx.writeBudget.max) {
			return { ok: false, error: '本轮记够了：一轮对话最多记 2 条，下轮再说' };
		}
		const kind = args.kind;
		if (typeof kind !== 'string' || !MEMORY_KINDS.includes(kind as MemoryKind)) {
			return {
				ok: false,
				error: `参数不合法：kind 必须是 ${MEMORY_KINDS.join(' | ')} 之一`,
			};
		}
		const content = typeof args.content === 'string' ? args.content.trim() : '';
		if (content === '') return { ok: false, error: '参数不合法：content 得是非空字符串' };
		if (content.length > MEMORY_CONTENT_MAX) {
			return { ok: false, error: `参数不合法：content 超过 ${MEMORY_CONTENT_MAX} 字上限` };
		}

		// embed 失败（拒钥/超时）照常抛出，由循环的单工具 try/catch 序列化为 tool 结果喂回
		const [vec] = await embed(ctx.apiKey, [content]);
		// C6：写预算计数移到 embed 成功之后——embed 抛错（拒钥/超时）不再白白吃掉一次写预算
		ctx.writeBudget.used += 1;
		const outcome = await ctx.memoryRepo.create(ctx.userId, {
			kind: kind as MemoryKind,
			content,
			contentHash: sha256Hex(content),
			embedding: vec ?? null,
		});
		if (outcome.duplicate) {
			return { ok: true, duplicate: true, summary: '这条早记过了（去重跳过）' };
		}
		return {
			ok: true,
			memory: { id: outcome.memory?.id, kind, content },
			summary: `记下了（${kind}）`,
		};
	},
};

/** 白名单全集（循环只认这张表；表外工具名一律回「未知工具」） */
export const AGENT_TOOLS: readonly AgentTool[] = [
	listTasksTool,
	createTaskTool,
	searchKnowledgeTool,
	readMemoryTool,
	writeMemoryTool,
];

/** 转 OpenAI function calling 工具定义（chatTools 请求体 tools 参数） */
export function buildToolDefs(): ChatToolDef[] {
	return AGENT_TOOLS.map((t) => ({
		type: 'function' as const,
		function: { name: t.name, description: t.description, parameters: t.parameters },
	}));
}

/** 每轮会话 write_memory 预算上限 */
export const WRITE_MEMORY_MAX_PER_TURN = 2;
