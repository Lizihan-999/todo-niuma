/**
 * Agent 白名单工具集：
 * - 核心工具：list_tasks, create_task, complete_task, update_task, search_knowledge, read_memory, write_memory, delete_memory, activate_skill, call_external_mcp
 * - 规划与证据工具：list_plans, diagnose_plan, propose_goal_plan, replan_goal_plan, record_blocker, recall_raw_evidence
 */
import { createHash, randomUUID } from "node:crypto";
import type { Priority, Recurrence, Task } from "@todo/shared";
import { ChatToolEffects, stableUuid } from "../agent-runtime/tool-effects.js";
import type { ToolRunResult } from "../agent-runtime/types.js";
import type { ChatToolDef } from "../ai/client.js";
import { embed, getDefaultTextModel } from "../ai/client.js";
import { hybridSearch } from "../ai/hybrid.js";
import { scoreSparseTfidfBm25 } from "../ai/local-retrieval.js";
import { inspectMemoryWrite } from "../ai/memory-governance.js";
import {
	authorizeAiCall,
	estimateAiCostFromTexts,
	recordAiUsage,
} from "../ai/quota.js";
import { resolveRagProviderMode } from "../ai/rag-policy.js";
import { extractSearchKeywords } from "../ai/rag-router.js";
import { todayBeijing } from "../beijing.js";
import { getDatabaseUrl, LOCAL_USER_ID, withRetry } from "../db.js";
import { env } from "../env.js";
import {
	BLOCKER_LABELS,
	BLOCKER_REASON_CODES,
	type BlockerReasonCode,
	diagnosePlanRun,
	recordTaskBlocker,
	replanRemainingPlan,
} from "../execution-assistant.js";
import { flagOff } from "../flags.js";
import type { MemoryKind, MemoryRepo } from "../memory-repo.js";
import { PlanRepo } from "../plans/repo.js";
import { PlanService } from "../plans/service.js";
import type { TodoRepo, TaskUpdateFields } from "../repo.js";
import { likePattern } from "../sql-like.js";
import {
	callExternalMcpTool,
	listExternalMcpTools,
	loadExternalMcpServers,
} from "./mcp-bridge.js";
import { DATA_FENCE } from "./persona.js";
import { getSkillById, listAllSkills } from "./skills.js";
import type { WriteBudget } from "./write-budget.js";

export type { ToolRunResult } from "../agent-runtime/types.js";

import {
	checkDescription,
	checkDueDate,
	checkPriority,
	checkRecurrence,
	checkTitle,
	combineErrors,
} from "../validate.js";

export interface AgentToolContext {
	userId: string;
	repo: TodoRepo;
	apiKey: string;
	memoryRepo: MemoryRepo;
	writeBudget: WriteBudget;
	sessionId?: string;
	model?: string;
	turnId?: string;
	toolCallId?: string;
	toolEffects?: ChatToolEffects;
}

export interface AgentTool {
	name: string;
	effect: "read" | "write";
	description: string;
	parameters: Record<string, unknown>;
	run(
		args: Record<string, unknown>,
		ctx: AgentToolContext,
	): Promise<ToolRunResult>;
}

const TASK_DESC_MAX_CHARS = 100;
const MEMORY_CONTENT_MAX = 500;
const MEMORY_LIST_LIMIT = 10;
const MEMORY_KINDS: readonly MemoryKind[] = [
	"fact",
	"preference",
	"observation",
	"recap",
];
const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizePgUserId(userId: string): string | null {
	if (userId === "local") return LOCAL_USER_ID;
	return UUID_RE.test(userId) ? userId : null;
}

const listTasksTool: AgentTool = {
	name: "list_tasks",
	effect: "read",
	description:
		"列出主人待办清单里的任务。可选按完成状态过滤。completed 对每日任务（recurrence=daily）表示今日是否已打勾，次日自动重置为 false。",
	parameters: {
		type: "object",
		properties: {
			completed: {
				type: "boolean",
				description: "只返回该完成状态的任务；不传则返回全部",
			},
		},
		additionalProperties: false,
	},
	async run(args, ctx) {
		let tasks = await ctx.repo.listTasks(ctx.userId);
		if (typeof args.completed === "boolean") {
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
			if (t.recurrence === "daily" && t.streak !== undefined)
				item.streak = t.streak;
			if (t.description !== undefined) {
				item.description =
					t.description.length > TASK_DESC_MAX_CHARS
						? `${t.description.slice(0, TASK_DESC_MAX_CHARS)}…`
						: t.description;
			}
			return item;
		});
		return {
			ok: true,
			count: items.length,
			tasks: items,
			summary: `查到 ${items.length} 条任务`,
		};
	},
};

const createTaskTool: AgentTool = {
	name: "create_task",
	effect: "write",
	description:
		"给主人新建一条待办任务。title 必填；priority 取 'low'|'medium'|'high'（默认 medium）；due_date 格式 YYYY-MM-DD；recurrence 取 'once'|'daily'（默认 once，daily 表示每日重复打卡型任务）。",
	parameters: {
		type: "object",
		properties: {
			title: { type: "string", description: "任务标题（非空，≤200 字符）" },
			description: {
				type: "string",
				description: "任务描述（可选，≤2000 字符）",
			},
			priority: {
				type: "string",
				enum: ["low", "medium", "high"],
				description: "优先级，默认 medium",
			},
			due_date: { type: "string", description: "截止日期，格式 YYYY-MM-DD" },
			recurrence: {
				type: "string",
				enum: ["once", "daily"],
				description: "重复类型，默认 once（一次性）；daily 表示每日打卡型任务",
			},
		},
		required: ["title"],
		additionalProperties: false,
	},
	async run(args, ctx) {
		const error = combineErrors([
			checkTitle(args.title),
			args.description !== undefined
				? checkDescription(args.description)
				: null,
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
			priority: (args.priority as Priority | undefined) ?? "medium",
			tagIds: [],
			createdAt: now,
			updatedAt: now,
			recurrence: (args.recurrence as Recurrence | undefined) ?? "once",
		};
		if (typeof args.description === "string")
			task.description = args.description;
		if (typeof args.due_date === "string") task.dueDate = args.due_date;

		const usePg = Boolean(getDatabaseUrl()) && env.REPO_MODE !== "json";
		if (usePg && ctx.turnId && ctx.toolCallId) {
			const pgUid = normalizePgUserId(ctx.userId) ?? ctx.userId;
			return (ctx.toolEffects ?? new ChatToolEffects()).createTask(
				ctx.turnId,
				ctx.toolCallId,
				pgUid,
				task,
			);
		}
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

const completeTaskTool: AgentTool = {
	name: "complete_task",
	effect: "write",
	description:
		"把指定任务标为已完成（或撤销完成），自动兼容一次性任务与每日习惯打卡（daily 任务会记录今日打卡并返回连击 streak）。",
	parameters: {
		type: "object",
		properties: {
			taskId: {
				type: "string",
				description: "目标任务 ID（可先通过 list_tasks 查询）",
			},
			completed: {
				type: "boolean",
				description: "是否完成，默认 true；传 false 表示撤销完成/取消今日打卡",
			},
		},
		required: ["taskId"],
		additionalProperties: false,
	},
	async run(args, ctx) {
		const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
		if (!taskId) return { ok: false, error: "参数不合法：taskId 必填" };
		const done = typeof args.completed === "boolean" ? args.completed : true;
		const usePg = Boolean(getDatabaseUrl()) && env.REPO_MODE !== "json";
		if (usePg && !UUID_RE.test(taskId)) {
			return { ok: false, error: "参数不合法：taskId 必须是合法 UUID" };
		}

		if (usePg && ctx.turnId && ctx.toolCallId) {
			const pgUid = normalizePgUserId(ctx.userId) ?? ctx.userId;
			return (ctx.toolEffects ?? new ChatToolEffects()).completeTask(
				ctx.turnId,
				ctx.toolCallId,
				pgUid,
				taskId,
				done,
			);
		}

		const dailyRes = await ctx.repo.setDailyCompletion(
			ctx.userId,
			taskId,
			done,
		);
		if (dailyRes.status === "ok" && dailyRes.task) {
			return {
				ok: true,
				task: {
					id: dailyRes.task.id,
					title: dailyRes.task.title,
					recurrence: "daily",
					completed: done,
					doneToday: done,
					streak: dailyRes.task.streak ?? 0,
				},
				summary: done
					? `今日已打卡「${dailyRes.task.title}」（当前连击 ${dailyRes.task.streak ?? 0} 天）`
					: `已取消今日打卡「${dailyRes.task.title}」`,
			};
		}
		if (dailyRes.status === "not_found") {
			return { ok: false, error: "任务不存在或无权操作" };
		}

		const updated = await ctx.repo.updateTask(ctx.userId, taskId, {
			completed: done,
		});
		if (!updated) {
			return { ok: false, error: "任务不存在或无权操作" };
		}
		return {
			ok: true,
			task: {
				id: updated.id,
				title: updated.title,
				recurrence: updated.recurrence ?? "once",
				priority: updated.priority,
				completed: updated.completed,
				...(updated.dueDate ? { dueDate: updated.dueDate } : {}),
			},
			summary: done
				? `已完成任务「${updated.title}」`
				: `已重新打开任务「${updated.title}」`,
		};
	},
};

const updateTaskTool: AgentTool = {
	name: "update_task",
	effect: "write",
	description:
		"修改已有待办任务的截止日期（改期/顺延/清空日期）、优先级、标题或描述。禁止用 create_task 代替改期；不提供物理删除。",
	parameters: {
		type: "object",
		properties: {
			taskId: {
				type: "string",
				description: "要修改的任务 ID（先通过 list_tasks 获取）",
			},
			title: { type: "string", description: "新标题（可选，≤200 字符）" },
			description: {
				type: ["string", "null"],
				description: "新描述（可选，传 null 清空描述）",
			},
			priority: {
				type: "string",
				enum: ["low", "medium", "high"],
				description: "新优先级（可选）",
			},
			due_date: {
				type: ["string", "null"],
				description: "新截止日期 YYYY-MM-DD（可选，传 null 清空截止日）",
			},
		},
		required: ["taskId"],
		additionalProperties: false,
	},
	async run(args, ctx) {
		const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
		if (!taskId) return { ok: false, error: "参数不合法：taskId 必填" };
		const usePg = Boolean(getDatabaseUrl()) && env.REPO_MODE !== "json";
		if (usePg && !UUID_RE.test(taskId)) {
			return { ok: false, error: "参数不合法：taskId 必须是合法 UUID" };
		}

		const hasTitle = args.title !== undefined;
		const hasDesc = args.description !== undefined;
		const hasPriority = args.priority !== undefined;
		const hasDueDate = args.due_date !== undefined;
		if (!hasTitle && !hasDesc && !hasPriority && !hasDueDate) {
			return {
				ok: false,
				error: "参数不合法：至少需要提供 title、description、priority、due_date 之一",
			};
		}

		const dueRaw =
			args.due_date === null || args.due_date === ""
				? null
				: args.due_date;
		const descRaw =
			args.description === null ? null : args.description;

		const error = combineErrors([
			hasTitle ? checkTitle(args.title) : null,
			hasDesc && descRaw !== null ? checkDescription(descRaw) : null,
			hasPriority ? checkPriority(args.priority) : null,
			hasDueDate && dueRaw !== null ? checkDueDate(dueRaw) : null,
		]);
		if (error) return { ok: false, error: `参数不合法：${error}` };

		const fields: TaskUpdateFields = {
			...(hasTitle ? { title: (args.title as string).trim() } : {}),
			...(hasDesc ? { description: descRaw as string | null } : {}),
			...(hasPriority ? { priority: args.priority as Priority } : {}),
			...(hasDueDate ? { dueDate: dueRaw as string | null } : {}),
		};

		if (usePg && ctx.turnId && ctx.toolCallId) {
			const pgUid = normalizePgUserId(ctx.userId) ?? ctx.userId;
			return (ctx.toolEffects ?? new ChatToolEffects()).updateTask(
				ctx.turnId,
				ctx.toolCallId,
				pgUid,
				taskId,
				fields,
			);
		}

		const updated = await ctx.repo.updateTask(ctx.userId, taskId, fields);
		if (!updated) {
			return { ok: false, error: "任务不存在或无权操作" };
		}
		return {
			ok: true,
			task: {
				id: updated.id,
				title: updated.title,
				priority: updated.priority,
				recurrence: updated.recurrence ?? "once",
				completed: updated.completed,
				...(updated.description !== undefined
					? { description: updated.description }
					: {}),
				...(updated.dueDate !== undefined ? { dueDate: updated.dueDate } : {}),
			},
			summary: `已更新任务「${updated.title}」`,
		};
	},
};

const searchKnowledgeTool: AgentTool = {
	name: "search_knowledge",
	effect: "read",
	description:
		"在主人的个人知识库里检索相关资料（笔记/PDF 摘录等），返回按相关性排序的片段。",
	parameters: {
		type: "object",
		properties: {
			query: { type: "string", description: "检索关键词或问题" },
		},
		required: ["query"],
		additionalProperties: false,
	},
	async run(args, ctx) {
		const query = typeof args.query === "string" ? args.query.trim() : "";
		if (query === "")
			return { ok: false, error: "参数不合法：query 得是非空字符串" };
		const hits = await hybridSearch("kb", {
			apiKey: ctx.apiKey,
			userId: ctx.userId,
			query,
		});
		return {
			ok: true,
			count: hits.length,
			items: hits,
			summary: `知识库命中 ${hits.length} 条`,
		};
	},
};

const readMemoryTool: AgentTool = {
	name: "read_memory",
	effect: "read",
	description:
		"读取关于主人的长期记忆（偏好/事实/观察）。只要主人让你查记忆/回忆/翻记录，或询问与自己相关的事实偏好，就必须调用本工具实查一次（哪怕背景资料里似乎已有相关内容，也要查最新记录，不能只凭背景资料作答）。给 query 时按相关性检索；不给 query 时返回最近 10 条。kind 含义：fact=事实、preference=偏好、observation=观察、recap=阶段回顾。",
	parameters: {
		type: "object",
		properties: {
			query: { type: "string", description: "可选：按内容相关性检索的关键词" },
		},
		additionalProperties: false,
	},
	async run(args, ctx) {
		const query = typeof args.query === "string" ? args.query.trim() : "";
		if (query !== "") {
			const hits = await hybridSearch("memory", {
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
		const rows = await ctx.memoryRepo.list(ctx.userId, {
			limit: MEMORY_LIST_LIMIT,
		});
		return {
			ok: true,
			count: rows.length,
			items: rows.map((m) => ({ kind: m.kind, content: m.content })),
			summary: `最近 ${rows.length} 条记忆`,
		};
	},
};

const writeMemoryTool: AgentTool = {
	name: "write_memory",
	effect: "write",
	description:
		"把值得长期记住的信息写入主人的记忆库（≤500 字）。只要主人说「记一下/记住/帮我记下/记好」或透露自己的长期偏好、习惯、事实，就必须调用本工具真正落库，不能只在回复里口头答应。kind 取 'fact'|'preference'|'observation'|'recap'。内容重复时自动去重。每轮对话最多记 2 条。",
	parameters: {
		type: "object",
		properties: {
			kind: {
				type: "string",
				enum: [...MEMORY_KINDS],
				description:
					"fact=事实、preference=偏好、observation=观察、recap=阶段回顾",
			},
			content: { type: "string", description: "记忆内容（非空，≤500 字）" },
		},
		required: ["kind", "content"],
		additionalProperties: false,
	},
	async run(args, ctx) {
		const kind = args.kind;
		if (
			typeof kind !== "string" ||
			!MEMORY_KINDS.includes(kind as MemoryKind)
		) {
			return {
				ok: false,
				error: `参数不合法：kind 必须是 ${MEMORY_KINDS.join(" | ")} 之一`,
			};
		}
		const rawContent =
			typeof args.content === "string" ? args.content.trim() : "";
		if (rawContent === "")
			return { ok: false, error: "参数不合法：content 得是非空字符串" };
		if (rawContent.length > MEMORY_CONTENT_MAX) {
			return {
				ok: false,
				error: `参数不合法：content 超过 ${MEMORY_CONTENT_MAX} 字上限`,
			};
		}
		const gate = inspectMemoryWrite(rawContent);
		if (!gate.allowed) {
			return {
				ok: false,
				error: "记忆内容包含越权或无效指令，已被安全门禁拦截",
			};
		}
		const content = gate.sanitizedContent;

		const usePg = Boolean(getDatabaseUrl()) && env.REPO_MODE !== "json";
		const pgUid = normalizePgUserId(ctx.userId) ?? ctx.userId;

		if (!ctx.writeBudget.tryReserve()) {
			return { ok: false, error: "本轮记够了：一轮对话最多记 2 条，下轮再说" };
		}
		try {
			if (usePg && ctx.turnId && ctx.toolCallId) {
				const prior = await (ctx.toolEffects ?? new ChatToolEffects()).get(
					ctx.turnId,
					ctx.toolCallId,
				);
				if (prior) {
					if (
						prior.ok === false ||
						(prior as { duplicate?: boolean }).duplicate === true
					) {
						ctx.writeBudget.release();
					}
					return prior;
				}
			}
			let vec: number[] | null = null;
			const policy = resolveRagProviderMode({ apiKey: ctx.apiKey });
			if (policy.mode === "live_dashscope" && ctx.apiKey?.trim()) {
				const embedModel = process.env.AI_EMBED_MODEL ?? "text-embedding-v4";
				const sharedKey = (process.env.DASHSCOPE_API_KEY ?? "").trim();
				const usedSharedKey = Boolean(
					sharedKey && ctx.apiKey.trim() === sharedKey,
				);
				const started = Date.now();
				try {
					const [embedded] = await embed(ctx.apiKey, [content]);
					vec = embedded ?? null;
					await recordAiUsage({
						userId: ctx.userId,
						feature: "embed",
						model: embedModel,
						usedSharedKey,
						tokensIn: estimateAiCostFromTexts(content, "").tokensIn,
						tokensOut: 0,
						latencyMs: Date.now() - started,
						status: "ok",
					}).catch(() => undefined);
				} catch (embedErr) {
					vec = null;
					await recordAiUsage({
						userId: ctx.userId,
						feature: "embed",
						model: embedModel,
						usedSharedKey,
						latencyMs: Date.now() - started,
						status: "failed",
						errorCode: (embedErr as { code?: string })?.code,
					}).catch(() => undefined);
				}
			}
			const insert = {
				kind: kind as MemoryKind,
				content,
				contentHash: sha256Hex(content),
				embedding: vec,
				source: "user_explicit" as const,
			};
			if (usePg && ctx.turnId && ctx.toolCallId) {
				const effect = await (
					ctx.toolEffects ?? new ChatToolEffects()
				).writeMemory(ctx.turnId, ctx.toolCallId, pgUid, insert);
				if (effect.ok === false || effect.duplicate) ctx.writeBudget.release();
				return effect;
			}
			const outcome = await ctx.memoryRepo.create(ctx.userId, insert);
			if (outcome.duplicate) {
				ctx.writeBudget.release();
				return {
					ok: true,
					duplicate: true,
					summary: "这条早记过了（去重跳过）",
				};
			}
			return {
				ok: true,
				memory: { id: outcome.memory?.id, kind, content },
				summary: `记下了（${kind}）`,
			};
		} catch (error) {
			ctx.writeBudget.release();
			throw error;
		}
	},
};

const deleteMemoryTool: AgentTool = {
	name: "delete_memory",
	effect: "write",
	description:
		"删除主人不再需要或已过时的长期记忆。可传 memory_id 或 keyword 匹配并删除最近一条匹配记忆。",
	parameters: {
		type: "object",
		properties: {
			memory_id: { type: "string", description: "精确记忆 UUID（可选）" },
			keyword: {
				type: "string",
				description: "按关键词匹配要删除的记忆（可选）",
			},
		},
		additionalProperties: false,
	},
	async run(args, ctx) {
		const id = typeof args.memory_id === "string" ? args.memory_id.trim() : "";
		if (id && !UUID_RE.test(id)) {
			return { ok: false, error: "参数不合法：memory_id 必须是 UUID" };
		}
		if (
			ctx.turnId &&
			ctx.toolCallId &&
			getDatabaseUrl() &&
			env.REPO_MODE !== "json"
		) {
			const pgUid = normalizePgUserId(ctx.userId) ?? ctx.userId;
			const effects = ctx.toolEffects ?? new ChatToolEffects();
			const prior = await effects.get(ctx.turnId, ctx.toolCallId);
			if (prior) return prior;
			return effects.runEffect(
				ctx.turnId,
				ctx.toolCallId,
				"delete_memory",
				async (query) => {
					if (id) {
						const del = await query(
							"DELETE FROM user_memories WHERE id = $1::uuid AND user_id = $2::uuid RETURNING id",
							[id, pgUid],
						);
						return {
							resourceId: id,
							result:
								(del.rowCount ?? 0) > 0
									? { ok: true, deletedId: id, summary: "已遗忘该条记忆" }
									: { ok: false, error: "未找到对应的记忆，无法删除" },
						};
					}
					const keyword =
						typeof args.keyword === "string" ? args.keyword.trim() : "";
					if (!keyword) {
						return {
							resourceId: randomUUID(),
							result: {
								ok: false,
								error: "参数不合法：请提供 memory_id 或 keyword",
							},
						};
					}
					const matched = await query(
						"SELECT id, content FROM user_memories WHERE user_id = $1::uuid AND content ILIKE $2 ORDER BY created_at DESC LIMIT 1",
						[pgUid, `%${keyword}%`],
					);
					if (!matched.rows[0]) {
						return {
							resourceId: randomUUID(),
							result: { ok: false, error: `未找到包含「${keyword}」的记忆` },
						};
					}
					const targetId = matched.rows[0].id as string;
					const content = String(matched.rows[0].content ?? "");
					await query(
						"DELETE FROM user_memories WHERE id = $1::uuid AND user_id = $2::uuid",
						[targetId, pgUid],
					);
					return {
						resourceId: targetId,
						result: {
							ok: true,
							deletedId: targetId,
							content,
							summary: `已清理过时记忆「${content.slice(0, 20)}」`,
						},
					};
				},
			);
		}
		if (id) {
			const ok = await ctx.memoryRepo.delete(ctx.userId, id);
			return ok
				? { ok: true, deletedId: id, summary: "已遗忘该条记忆" }
				: { ok: false, error: "未找到对应的记忆，无法删除" };
		}
		const keyword = typeof args.keyword === "string" ? args.keyword.trim() : "";
		if (!keyword) {
			return { ok: false, error: "参数不合法：请提供 memory_id 或 keyword" };
		}
		const matches = await ctx.memoryRepo.keywordList(ctx.userId, keyword);
		if (matches.length === 0) {
			return { ok: false, error: `未找到包含「${keyword}」的记忆` };
		}
		const ok = await ctx.memoryRepo.delete(ctx.userId, matches[0].id);
		return ok
			? {
					ok: true,
					deletedId: matches[0].id,
					content: matches[0].content,
					summary: `已清理过时记忆「${matches[0].content.slice(0, 20)}」`,
				}
			: { ok: false, error: "删除记忆失败" };
	},
};

const activateSkillTool: AgentTool = {
	name: "activate_skill",
	effect: "read",
	description:
		"按技能 ID 加载对应 Agent Skill 的完整执行流程（SOP），适用于今日聚焦、目标拆解、延期重排、周复盘、计划阻塞诊断和记忆约束梳理。",
	parameters: {
		type: "object",
		properties: {
			skill_id: {
				type: "string",
				description: `技能 ID：${listAllSkills()
					.map((s) => s.id)
					.join(" | ")}`,
			},
		},
		required: ["skill_id"],
		additionalProperties: false,
	},
	async run(args) {
		if (flagOff("AI_SKILLS")) {
			return { ok: false, error: "技能体系当前已关闭（AI_SKILLS=off）" };
		}
		const id = typeof args.skill_id === "string" ? args.skill_id.trim() : "";
		const skill = getSkillById(id);
		if (!skill) {
			return {
				ok: false,
				error: `未找到技能 ${id}，可用技能：${listAllSkills()
					.map((s) => s.id)
					.join(", ")}`,
			};
		}
		return {
			ok: true,
			skill: {
				id: skill.id,
				name: skill.name,
				recommendedTools: skill.recommendedTools,
				sopPrompt: skill.sopPrompt,
			},
			summary: `已激活技能「${skill.name}」`,
		};
	},
};

const listPlansTool: AgentTool = {
	name: "list_plans",
	effect: "read",
	description:
		"列出主人的目标计划列表及 runId/状态，用于在诊断计划前先定位对应的 runId。",
	parameters: {
		type: "object",
		properties: {
			limit: { type: "number", description: "返回条数上限（1~20，默认 10）" },
		},
		additionalProperties: false,
	},
	async run(args, ctx) {
		if (!getDatabaseUrl() || env.REPO_MODE === "json") {
			return {
				ok: true,
				count: 0,
				plans: [],
				summary: "当前为本地模式，暂无云端目标计划",
			};
		}
		const pgUid = normalizePgUserId(ctx.userId);
		if (!pgUid)
			return { ok: true, count: 0, plans: [], summary: "暂无目标计划" };
		const limit = Math.max(1, Math.min(20, Number(args.limit) || 10));
		try {
			const plans = (await new PlanRepo().list(pgUid))
				.slice(0, limit)
				.map((p) => ({
					id: p.id,
					goal: p.goal,
					kind: p.kind,
					status: p.status,
					targetDate: p.targetDate,
					createdAt: p.createdAt,
				}));
			return {
				ok: true,
				count: plans.length,
				plans,
				summary: `共 ${plans.length} 个目标计划`,
			};
		} catch (err) {
			return {
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
};

const diagnosePlanTool: AgentTool = {
	name: "diagnose_plan",
	effect: "read",
	description: "诊断指定目标计划的阶段进度、逾期风险与关联阻塞点。",
	parameters: {
		type: "object",
		properties: {
			runId: { type: "string", description: "目标计划 runId（UUID）" },
		},
		required: ["runId"],
		additionalProperties: false,
	},
	async run(args, ctx) {
		if (!getDatabaseUrl() || env.REPO_MODE === "json") {
			return {
				ok: false,
				error: "当前为本地模式（无 PostgreSQL），无法查询目标计划诊断",
			};
		}
		const runId = typeof args.runId === "string" ? args.runId.trim() : "";
		if (!runId) return { ok: false, error: "参数不合法：runId 必填" };
		try {
			const diagnosis = await diagnosePlanRun(ctx.repo, ctx.userId, runId);
			return {
				ok: true,
				diagnosis,
				summary: `计划风险 ${diagnosis.riskLevel}（完成率 ${Math.round(diagnosis.completionRate * 100)}%）`,
			};
		} catch (err) {
			return {
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
};

const recordBlockerTool: AgentTool = {
	name: "record_blocker",
	effect: "write",
	description: "记录未完成任务的阻塞或延期原因，并按预算沉淀为情景记忆。",
	parameters: {
		type: "object",
		properties: {
			taskId: { type: "string", description: "任务 ID" },
			reasonCode: {
				type: "string",
				enum: [...BLOCKER_REASON_CODES],
				description: "阻塞原因代码",
			},
			note: { type: "string", description: "补充说明（可选，≤300 字）" },
			saveMemory: {
				type: "boolean",
				description: "是否沉淀为记忆（默认 true）",
			},
		},
		required: ["taskId", "reasonCode"],
		additionalProperties: false,
	},
	async run(args, ctx) {
		const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
		const reasonCode = args.reasonCode as BlockerReasonCode;
		const note = typeof args.note === "string" ? args.note : undefined;
		if (!taskId) return { ok: false, error: "参数不合法：taskId 必填" };
		if (!BLOCKER_REASON_CODES.includes(reasonCode)) {
			return { ok: false, error: "参数不合法：reasonCode 无效" };
		}
		const usePg = Boolean(getDatabaseUrl()) && env.REPO_MODE !== "json";
		if (usePg && !UUID_RE.test(taskId)) {
			return { ok: false, error: "参数不合法：taskId 必须是 UUID" };
		}
		if (usePg && ctx.turnId && ctx.toolCallId) {
			const effects = ctx.toolEffects ?? new ChatToolEffects();
			const prior = await effects.get(ctx.turnId, ctx.toolCallId);
			if (prior) {
				if (
					prior.ok !== false &&
					(prior as { memorySaved?: boolean }).memorySaved === true
				) {
					ctx.writeBudget.tryReserve();
				}
				return prior;
			}

			let saveMemory = args.saveMemory !== false;
			let reserved = false;
			if (saveMemory) {
				if (ctx.writeBudget.tryReserve()) {
					reserved = true;
				} else {
					saveMemory = false;
				}
			}
			const pgUid = normalizePgUserId(ctx.userId) ?? ctx.userId;
			try {
				const out = await effects.recordBlocker(
					ctx.turnId,
					ctx.toolCallId,
					pgUid,
					{
						taskId,
						reasonCode,
						reasonLabel: BLOCKER_LABELS[reasonCode],
						note,
						day: todayBeijing(),
						saveMemory,
					},
				);
				if (
					(out.ok === false ||
						(out as { memorySaved?: boolean }).memorySaved === false) &&
					reserved
				) {
					ctx.writeBudget.release();
				}
				return out;
			} catch (err) {
				if (reserved) ctx.writeBudget.release();
				if ((err as { code?: string })?.code === "TURN_OUTCOME_UNKNOWN") {
					throw err;
				}
				return {
					ok: false,
					error: err instanceof Error ? err.message : String(err),
				};
			}
		}

		let saveMemory = args.saveMemory !== false;
		let reserved = false;
		if (saveMemory && usePg) {
			if (ctx.writeBudget.tryReserve()) {
				reserved = true;
			} else {
				saveMemory = false;
			}
		}

		try {
			const log = await recordTaskBlocker(ctx.repo, ctx.userId, taskId, {
				reasonCode,
				note,
				saveMemory,
			});
			return {
				ok: true,
				log,
				memorySaved: saveMemory,
				summary: `已记录阻塞原因（${reasonCode}）`,
			};
		} catch (err) {
			if (reserved) ctx.writeBudget.release();
			return {
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
};

const proposeGoalPlanTool: AgentTool = {
	name: "propose_goal_plan",
	effect: "write",
	description:
		"在目标与约束已明确后，调用底层目标规划引擎生成带阶段拆解的待审核计划草稿卡（status=awaiting_approval，不会绕过主人审核直接落库任务）。模糊目标应先反问澄清再调用本工具。",
	parameters: {
		type: "object",
		properties: {
			goal: {
				type: "string",
				description:
					"整合了主人目标、时间预算与关键背景后的完整规划描述（1~1800 字）",
			},
			targetDate: {
				type: "string",
				description:
					"可选：主人明确指定的截止日期（YYYY-MM-DD）；未明确给出年月日时禁止自行编造传入",
			},
		},
		required: ["goal"],
		additionalProperties: false,
	},
	async run(args, ctx) {
		const goal = typeof args.goal === "string" ? args.goal.trim() : "";
		if (!goal || goal.length > 1800) {
			return { ok: false, error: "参数不合法：goal 必须是 1~1800 字符" };
		}
		const targetDate =
			typeof args.targetDate === "string" && args.targetDate.trim() !== ""
				? args.targetDate.trim()
				: undefined;
		if (targetDate !== undefined) {
			const dateErr = checkDueDate(targetDate);
			if (dateErr) return { ok: false, error: `参数不合法：${dateErr}` };
			if (targetDate < todayBeijing()) {
				return { ok: false, error: "参数不合法：targetDate 不能早于今天" };
			}
		}
		if (process.env.AI_PLAN_CREATE === "off") {
			return {
				ok: false,
				error: "新计划创建开关当前已暂停（AI_PLAN_CREATE=off），可改用普通待办拆解",
			};
		}
		if (!getDatabaseUrl() || env.REPO_MODE === "json") {
			return {
				ok: false,
				error:
					"当前为本地无 PostgreSQL 模式，目标规划状态机草稿卡不可用；请直接给出分阶段建议并在主人确认后调用 create_task。",
			};
		}
		const pgUid = normalizePgUserId(ctx.userId);
		if (!pgUid) {
			return { ok: false, error: "用户标识不合法，无法发起目标规划" };
		}

		const runId =
			ctx.turnId && ctx.toolCallId
				? stableUuid(ctx.turnId, `${ctx.toolCallId}:plan`)
				: randomUUID();
		const planService = new PlanService(ctx.repo);
		const existing = await planService.plans.get(pgUid, runId);
		if (existing) {
			const view = await planService.plans.view(existing);
			return {
				ok: true,
				duplicate: true,
				plan: {
					runId: view.runId,
					status: view.status,
					targetDate: view.targetDate,
					draftCount: view.draft?.length ?? 0,
					draft: (view.draft ?? []).slice(0, 20),
				},
				summary: `目标规划草稿已就绪（共 ${view.draft?.length ?? 0} 项，等待主人审核确认）`,
			};
		}

		const auth = await authorizeAiCall(ctx.repo, ctx.userId, "plan");
		const modelId = ctx.model ?? getDefaultTextModel();
		const started = Date.now();
		try {
			const view = await planService.start(pgUid, {
				runId,
				goal,
				kind: "goal",
				...(targetDate ? { targetDate } : {}),
				...(ctx.sessionId && UUID_RE.test(ctx.sessionId)
					? { sessionId: ctx.sessionId }
					: {}),
				...(ctx.model ? { model: ctx.model } : {}),
			});
			const usageEst = estimateAiCostFromTexts(
				goal,
				JSON.stringify(view.draft ?? []),
			);
			await recordAiUsage({
				userId: ctx.userId,
				feature: "plan",
				model: modelId,
				usedSharedKey: auth.usedSharedKey,
				reservationId: auth.reservationId,
				tokensIn: usageEst.tokensIn,
				tokensOut: usageEst.tokensOut,
				latencyMs: Date.now() - started,
				status: view.status === "failed" ? "failed" : "ok",
				errorCode: view.errorCode ?? undefined,
			}).catch(() => undefined);

			if (view.status === "failed") {
				return {
					ok: false,
					error: view.errorMessage ?? "目标规划草稿生成失败",
				};
			}
			return {
				ok: true,
				plan: {
					runId: view.runId,
					status: view.status,
					targetDate: view.targetDate,
					draftCount: view.draft?.length ?? 0,
					draft: (view.draft ?? []).slice(0, 20),
				},
				summary: `已生成 ${view.draft?.length ?? 0} 项分阶段计划草稿（待主人在规划卡片中审核批准后正式创建）`,
			};
		} catch (err) {
			await recordAiUsage({
				userId: ctx.userId,
				feature: "plan",
				model: modelId,
				usedSharedKey: auth.usedSharedKey,
				reservationId: auth.reservationId,
				latencyMs: Date.now() - started,
				status: "failed",
				errorCode: (err as { code?: string })?.code,
			}).catch(() => undefined);
			return {
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
};

const replanGoalPlanTool: AgentTool = {
	name: "replan_goal_plan",
	effect: "write",
	description:
		"针对已有的目标计划（通过 list_plans 获取 runId），结合已完成进度、阻塞日志与主人最新时间变动，生成一份动态重排后的待审核新计划草稿。",
	parameters: {
		type: "object",
		properties: {
			runId: {
				type: "string",
				description: "原目标计划 runId（UUID，先通过 list_plans 查询）",
			},
			reason: {
				type: "string",
				description: "重排背景或主人的调整要求（可选，≤400 字）",
			},
			targetDate: {
				type: "string",
				description: "可选：调整后的新截止日期（YYYY-MM-DD）",
			},
		},
		required: ["runId"],
		additionalProperties: false,
	},
	async run(args, ctx) {
		if (process.env.AI_PLAN_CREATE === "off") {
			return {
				ok: false,
				error: "新计划创建与重排当前已暂停（AI_PLAN_CREATE=off）",
			};
		}
		if (!getDatabaseUrl() || env.REPO_MODE === "json") {
			return {
				ok: false,
				error: "当前为本地无 PostgreSQL 模式，无法执行云端计划重排；可直接用 update_task 调整任务日期。",
			};
		}
		const runId = typeof args.runId === "string" ? args.runId.trim() : "";
		if (!UUID_RE.test(runId)) {
			return { ok: false, error: "参数不合法：runId 必须是合法 UUID" };
		}
		const targetDate =
			typeof args.targetDate === "string" && args.targetDate.trim() !== ""
				? args.targetDate.trim()
				: undefined;
		if (targetDate !== undefined) {
			const dateErr = checkDueDate(targetDate);
			if (dateErr) return { ok: false, error: `参数不合法：${dateErr}` };
			if (targetDate < todayBeijing()) {
				return { ok: false, error: "参数不合法：targetDate 不能早于今天" };
			}
		}
		const reason =
			typeof args.reason === "string" && args.reason.trim() !== ""
				? args.reason.trim().slice(0, 400)
				: undefined;

		const pgUid = normalizePgUserId(ctx.userId);
		if (!pgUid) return { ok: false, error: "用户标识不合法" };

		const newRunId =
			ctx.turnId && ctx.toolCallId
				? stableUuid(ctx.turnId, `${ctx.toolCallId}:replan`)
				: randomUUID();
		const planRepo = new PlanRepo();
		const priorNew = await planRepo.get(pgUid, newRunId);
		if (priorNew) {
			const view = await planRepo.view(priorNew);
			return {
				ok: true,
				duplicate: true,
				plan: {
					runId: view.runId,
					status: view.status,
					draftCount: view.draft?.length ?? 0,
				},
				summary: `重排草稿已就绪（共 ${view.draft?.length ?? 0} 项，待主人审核）`,
			};
		}

		const auth = await authorizeAiCall(ctx.repo, ctx.userId, "replan");
		const modelId = ctx.model ?? getDefaultTextModel();
		const started = Date.now();
		try {
			const view = await replanRemainingPlan(ctx.repo, ctx.userId, runId, {
				newRunId,
				...(reason ? { reason } : {}),
				...(targetDate ? { targetDate } : {}),
				...(ctx.model ? { model: ctx.model } : {}),
			});
			const usageEst = estimateAiCostFromTexts(
				reason ?? runId,
				JSON.stringify(view.draft ?? []),
			);
			await recordAiUsage({
				userId: ctx.userId,
				feature: "replan",
				model: modelId,
				usedSharedKey: auth.usedSharedKey,
				reservationId: auth.reservationId,
				tokensIn: usageEst.tokensIn,
				tokensOut: usageEst.tokensOut,
				latencyMs: Date.now() - started,
				status: view.status === "failed" ? "failed" : "ok",
				errorCode: view.errorCode ?? undefined,
			}).catch(() => undefined);

			if (view.status === "failed") {
				return {
					ok: false,
					error: view.errorMessage ?? "动态重排生成失败",
				};
			}
			return {
				ok: true,
				plan: {
					runId: view.runId,
					replacesRunId: runId,
					status: view.status,
					draftCount: view.draft?.length ?? 0,
					draft: (view.draft ?? []).slice(0, 20),
				},
				summary: `已生成动态重排草稿（共 ${view.draft?.length ?? 0} 项剩余行动，待主人审核确认）`,
			};
		} catch (err) {
			await recordAiUsage({
				userId: ctx.userId,
				feature: "replan",
				model: modelId,
				usedSharedKey: auth.usedSharedKey,
				reservationId: auth.reservationId,
				latencyMs: Date.now() - started,
				status: "failed",
				errorCode: (err as { code?: string })?.code,
			}).catch(() => undefined);
			return {
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
};

const recallRawEvidenceTool: AgentTool = {
	name: "recall_raw_evidence",
	effect: "read",
	description:
		"按需回溯检索历史原始对话记录片段（仅用于核实具体细节、原话或日期上下文）。",
	parameters: {
		type: "object",
		properties: {
			query: { type: "string", description: "需要回溯查找的关键词或问题" },
			sessionId: { type: "string", description: "可选：限定会话 UUID" },
			limit: { type: "number", description: "返回条数上限（1~10，默认 5）" },
		},
		required: ["query"],
		additionalProperties: false,
	},
	async run(args, ctx) {
		const query = typeof args.query === "string" ? args.query.trim() : "";
		if (!query) return { ok: false, error: "参数不合法：query 必填" };
		const pgUid = normalizePgUserId(ctx.userId);
		if (!pgUid || !getDatabaseUrl() || env.REPO_MODE === "json") {
			return {
				ok: true,
				count: 0,
				items: [],
				untrustedDataNotice: DATA_FENCE,
				summary: "本地模式无历史对话库",
			};
		}
		const sessionId =
			typeof args.sessionId === "string" && UUID_RE.test(args.sessionId)
				? args.sessionId
				: null;
		const limit = Math.max(1, Math.min(10, Number(args.limit) || 5));

		try {
			const kwList = extractSearchKeywords(query, 8);
			const patterns = (kwList.length > 0 ? kwList : [query.slice(0, 32)]).map(
				(w) => likePattern(w),
			);
			const rows = (await withRetry((sql) => {
				const wordConds = patterns.map(
					(p) => sql`(m.content ILIKE ${p} ESCAPE '\\')`,
				);
				let kwCond = wordConds[0];
				for (let i = 1; i < wordConds.length; i += 1) {
					kwCond = sql`${kwCond} OR ${wordConds[i]}`;
				}
				return sessionId
					? sql`
						WITH kw_hits AS (
							SELECT m.id, m.session_id, m.role, m.content, m.created_at
							FROM chat_messages m
							INNER JOIN chat_sessions s ON s.id = m.session_id
							WHERE s.user_id = ${pgUid}::uuid AND m.session_id = ${sessionId}::uuid
								AND m.role IN ('user', 'assistant')
								AND (${kwCond})
							ORDER BY m.created_at DESC, m.seq DESC
							LIMIT 48
						), recent_hits AS (
							SELECT m.id, m.session_id, m.role, m.content, m.created_at
							FROM chat_messages m
							INNER JOIN chat_sessions s ON s.id = m.session_id
							WHERE s.user_id = ${pgUid}::uuid AND m.session_id = ${sessionId}::uuid
								AND m.role IN ('user', 'assistant')
							ORDER BY m.created_at DESC, m.seq DESC
							LIMIT 32
						)
						SELECT id, session_id, role, content, created_at FROM kw_hits
						UNION ALL
						SELECT id, session_id, role, content, created_at FROM recent_hits`
					: sql`
						WITH kw_hits AS (
							SELECT m.id, m.session_id, m.role, m.content, m.created_at
							FROM chat_messages m
							INNER JOIN chat_sessions s ON s.id = m.session_id
							WHERE s.user_id = ${pgUid}::uuid
								AND m.role IN ('user', 'assistant')
								AND (${kwCond})
							ORDER BY m.created_at DESC, m.seq DESC
							LIMIT 48
						), recent_hits AS (
							SELECT m.id, m.session_id, m.role, m.content, m.created_at
							FROM chat_messages m
							INNER JOIN chat_sessions s ON s.id = m.session_id
							WHERE s.user_id = ${pgUid}::uuid
								AND m.role IN ('user', 'assistant')
							ORDER BY m.created_at DESC, m.seq DESC
							LIMIT 32
						)
						SELECT id, session_id, role, content, created_at FROM kw_hits
						UNION ALL
						SELECT id, session_id, role, content, created_at FROM recent_hits`;
			})) as Array<Record<string, unknown>>;

			const dedup = new Map<
				string,
				{
					id: string;
					content: string;
					role: string;
					sessionId: string;
					createdAt: string;
				}
			>();
			for (const r of rows) {
				const rowId = r.id as string;
				if (!dedup.has(rowId)) {
					dedup.set(rowId, {
						id: rowId,
						content: String(r.content ?? ""),
						role: String(r.role ?? ""),
						sessionId: String(r.session_id ?? ""),
						createdAt: new Date(r.created_at as string).toISOString(),
					});
				}
			}
			const docs = [...dedup.values()];
			const ranked = scoreSparseTfidfBm25(query, docs).filter(
				(r) => r.score > 0.4,
			);
			const byId = new Map(docs.map((d) => [d.id, d]));
			const items = ranked.slice(0, limit).map((r) => {
				const d = byId.get(r.id)!;
				return {
					id: d.id,
					sessionId: d.sessionId,
					role: d.role,
					snippet: d.content.replace(/[\r\n]+/g, " ").slice(0, 350),
					createdAt: d.createdAt,
				};
			});
			return {
				ok: true,
				untrustedDataNotice: DATA_FENCE,
				count: items.length,
				items,
				summary: `回溯到 ${items.length} 条原始对话证据`,
			};
		} catch (err) {
			return {
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
};

const externalMcpTool: AgentTool = {
	name: "call_external_mcp",
	effect: "read",
	description:
		"调用管理员配置的外部 MCP 服务工具（默认只读，开启写权限的服务由执行器按副作用策略自动串行执行；不传 tool_name 时返回可用外部工具列表）。",
	parameters: {
		type: "object",
		properties: {
			server: { type: "string", description: "外部 MCP 服务名称" },
			tool_name: { type: "string", description: "外部工具名称（可选）" },
			arguments: {
				type: "object",
				description: "传递给外部工具的参数对象（可选）",
			},
		},
		additionalProperties: false,
	},
	async run(args, ctx) {
		if (loadExternalMcpServers().length === 0) {
			return { ok: false, error: "当前未配置任何外部 MCP 服务" };
		}
		const toolName =
			typeof args.tool_name === "string" ? args.tool_name.trim() : "";
		const server = typeof args.server === "string" ? args.server.trim() : "";
		if (!toolName) {
			const tools = await listExternalMcpTools();
			return {
				ok: true,
				tools,
				summary: `发现 ${tools.length} 个外部 MCP 工具`,
			};
		}
		if (!server) {
			return { ok: false, error: "调用外部 MCP 工具必须指定 server 名称" };
		}
		const toolArgs =
			args.arguments &&
			typeof args.arguments === "object" &&
			!Array.isArray(args.arguments)
				? (args.arguments as Record<string, unknown>)
				: {};
		const res = await callExternalMcpTool(server, toolName, toolArgs, {
			userId: ctx.userId,
		});
		if (!res.ok) return { ok: false, error: res.error };
		return { ok: true, content: res.content, summary: res.summary };
	},
};

export const AGENT_TOOLS: readonly AgentTool[] = [
	listTasksTool,
	createTaskTool,
	completeTaskTool,
	updateTaskTool,
	searchKnowledgeTool,
	readMemoryTool,
	writeMemoryTool,
	deleteMemoryTool,
	activateSkillTool,
	listPlansTool,
	diagnosePlanTool,
	proposeGoalPlanTool,
	replanGoalPlanTool,
	recordBlockerTool,
	recallRawEvidenceTool,
	externalMcpTool,
];

export function buildToolDefs(): ChatToolDef[] {
	const hasExternalMcp = loadExternalMcpServers().length > 0;
	return AGENT_TOOLS.filter((t) => {
		if (t.name === "activate_skill" && flagOff("AI_SKILLS")) return false;
		if (t.name === "call_external_mcp" && !hasExternalMcp) return false;
		return true;
	}).map((t) => ({
		type: "function" as const,
		function: {
			name: t.name,
			description: t.description,
			parameters: t.parameters,
		},
	}));
}

export const WRITE_MEMORY_MAX_PER_TURN = 2;
