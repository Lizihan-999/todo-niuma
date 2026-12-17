import { createHash, randomUUID } from "node:crypto";
import type { Task } from "@todo/shared";
import { DATA_FENCE } from "../agent/persona.js";
import { getSkillById, listAllSkills } from "../agent/skills.js";
import { embed } from "../ai/client.js";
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
import { getDatabaseUrl, LOCAL_USER_ID, withRetry } from "../db.js";
import { env } from "../env.js";
import {
	BLOCKER_REASON_CODES,
	type BlockerReasonCode,
	buildTodayFocus,
	buildWeeklyReview,
	diagnosePlanRun,
	listTaskBlockers,
	recordTaskBlocker,
} from "../execution-assistant.js";
import { type MemoryKind, MemoryRepo } from "../memory-repo.js";
import {
	assertTextAllowedForUser,
	type ContentSecurityDeps,
} from "../middleware/content-security.js";
import { PlanRepo } from "../plans/repo.js";
import type { TodoRepo } from "../repo.js";
import { likePattern } from "../sql-like.js";
import {
	checkDescription,
	checkDueDate,
	checkPriority,
	checkTitle,
	combineErrors,
} from "../validate.js";

export interface McpJsonRpcRequest {
	jsonrpc?: string;
	id?: string | number | null;
	method?: string;
	params?: unknown;
}

export interface McpJsonRpcResponse {
	jsonrpc: "2.0";
	id: string | number | null;
	result?: unknown;
	error?: { code: number; message: string };
}

export interface McpServerContext {
	repo: TodoRepo;
	userId: string;
	readOnly?: boolean;
	securityDeps?: ContentSecurityDeps;
}

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LIST_ITEMS = 30;
const MAX_SNIPPET_CHARS = 350;
const MAX_PAYLOAD_CHARS = 16_000;

function hasPostgres(): boolean {
	return Boolean(getDatabaseUrl()) && env.REPO_MODE !== "json";
}

function normalizePgUserId(userId: string): string | null {
	if (userId === "local") return LOCAL_USER_ID;
	return UUID_RE.test(userId) ? userId : null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function sanitizeSnippet(text: string): string {
	return text
		.replace(/[\r\n]+/g, " ")
		.trim()
		.slice(0, MAX_SNIPPET_CHARS);
}

function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

const MCP_TOOLS = [
	{
		name: "todo_list_tasks",
		description: "列出当前用户的待办任务，可选按完成状态过滤。",
		inputSchema: {
			type: "object",
			properties: {
				completed: { type: "boolean" },
				limit: { type: "number" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "todo_create_task",
		description: "创建一条新待办任务。",
		inputSchema: {
			type: "object",
			properties: {
				title: { type: "string" },
				description: { type: "string" },
				priority: { type: "string", enum: ["low", "medium", "high"] },
				dueDate: { type: "string" },
			},
			required: ["title"],
			additionalProperties: false,
		},
	},
	{
		name: "todo_complete_task",
		description: "将指定任务标记为已完成或未完成（兼容每日打卡任务）。",
		inputSchema: {
			type: "object",
			properties: {
				taskId: { type: "string" },
				completed: { type: "boolean" },
			},
			required: ["taskId"],
			additionalProperties: false,
		},
	},
	{
		name: "todo_record_blocker",
		description: "记录未完成任务的阻塞或延期原因，并可选自动沉淀为情景记忆。",
		inputSchema: {
			type: "object",
			properties: {
				taskId: { type: "string" },
				reasonCode: { type: "string", enum: [...BLOCKER_REASON_CODES] },
				note: { type: "string" },
			},
			required: ["taskId", "reasonCode"],
			additionalProperties: false,
		},
	},
	{
		name: "todo_today_focus",
		description: "生成今日最重要的三个任务推荐及下一步建议。",
		inputSchema: {
			type: "object",
			properties: {},
			additionalProperties: false,
		},
	},
	{
		name: "todo_diagnose_plan",
		description: "诊断指定目标计划的阶段进度、逾期风险与阻塞点。",
		inputSchema: {
			type: "object",
			properties: { runId: { type: "string" } },
			required: ["runId"],
			additionalProperties: false,
		},
	},
	{
		name: "todo_get_execution_trace",
		description:
			"按 runId 查询目标计划或对话回合的步骤与工具执行轨迹（严格按当前用户隔离）。",
		inputSchema: {
			type: "object",
			properties: {
				runId: { type: "string" },
				scope: { type: "string", enum: ["plan", "chat"] },
			},
			required: ["runId"],
			additionalProperties: false,
		},
	},
	{
		name: "todo_weekly_review",
		description: "汇总近 7 日任务完成、每日打卡、阻塞原因并生成周复盘。",
		inputSchema: {
			type: "object",
			properties: { saveMemory: { type: "boolean" } },
			additionalProperties: false,
		},
	},
	{
		name: "todo_search_kb",
		description: "在个人知识库中混合检索相关笔记或文档片段。",
		inputSchema: {
			type: "object",
			properties: { query: { type: "string" }, limit: { type: "number" } },
			required: ["query"],
			additionalProperties: false,
		},
	},
	{
		name: "todo_recall_memory",
		description: "检索或列出用户的有效长期记忆（自动过滤已过期与已替代条目）。",
		inputSchema: {
			type: "object",
			properties: { query: { type: "string" }, limit: { type: "number" } },
			additionalProperties: false,
		},
	},
	{
		name: "todo_recall_raw_evidence",
		description: "按需回溯检索用户的原始历史对话记录片段。",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string" },
				sessionId: { type: "string" },
				limit: { type: "number" },
			},
			required: ["query"],
			additionalProperties: false,
		},
	},
	{
		name: "todo_upsert_constraint",
		description:
			"写入或更新用户的硬约束与长期偏好（自动进行实体级冲突替代与 TTL 治理）。",
		inputSchema: {
			type: "object",
			properties: {
				kind: {
					type: "string",
					enum: ["fact", "preference", "observation", "recap"],
				},
				content: { type: "string" },
			},
			required: ["content"],
			additionalProperties: false,
		},
	},
];

function ok(id: string | number | null, result: unknown): McpJsonRpcResponse {
	return { jsonrpc: "2.0", id, result };
}

function fail(
	id: string | number | null,
	code: number,
	message: string,
): McpJsonRpcResponse {
	return { jsonrpc: "2.0", id, error: { code, message } };
}

function boundedJsonText(data: unknown): string {
	const raw = JSON.stringify(data, null, 2);
	if (raw.length <= MAX_PAYLOAD_CHARS) return raw;
	return JSON.stringify(
		{
			truncated: true,
			preview: raw.slice(0, MAX_PAYLOAD_CHARS - 100),
		},
		null,
		2,
	);
}

function textResult(data: unknown, isError = false) {
	return {
		content: [{ type: "text", text: boundedJsonText(data) }],
		...(isError ? { isError: true } : {}),
	};
}

async function resolveMcpSearchKey(
	ctx: McpServerContext,
	feature: "chat" | "rag",
): Promise<{
	apiKey: string;
	usedCloudQuota: boolean;
	usedSharedKey: boolean;
}> {
	const envOffline =
		process.env.AI_RAG_MODE === "offline" ||
		process.env.AI_RAG_MODE === "offline_local";
	if (envOffline) {
		return { apiKey: "", usedCloudQuota: false, usedSharedKey: false };
	}
	try {
		const auth = await authorizeAiCall(
			ctx.repo,
			ctx.userId,
			feature === "rag" ? "chat" : "chat",
		);
		const policy = resolveRagProviderMode({ apiKey: auth.apiKey });
		return {
			apiKey: auth.apiKey,
			usedCloudQuota: policy.mode === "live_dashscope",
			usedSharedKey: auth.usedSharedKey,
		};
	} catch (err) {
		const mode = process.env.AI_RAG_MODE ?? "";
		if (
			mode === "live" ||
			mode === "live_dashscope" ||
			process.env.AI_LIVE_EMBED === "on"
		) {
			throw err;
		}
		return { apiKey: "", usedCloudQuota: false, usedSharedKey: false };
	}
}

export async function handleMcpJsonRpc(
	req: McpJsonRpcRequest,
	ctx: McpServerContext,
): Promise<McpJsonRpcResponse | null> {
	const id = req.id ?? null;
	const method = req.method;
	if (!method || typeof method !== "string") {
		return fail(id, -32600, "Invalid Request: missing method");
	}
	if (method === "notifications/initialized") {
		return null;
	}
	if (req.params !== undefined && !isPlainObject(req.params)) {
		return fail(id, -32602, "Invalid params: params must be a JSON object");
	}
	const params = isPlainObject(req.params) ? req.params : {};
	const isReadOnly =
		ctx.readOnly === true || process.env.MCP_READ_ONLY === "on";

	switch (method) {
		case "initialize":
			return ok(id, {
				protocolVersion: "2024-11-05",
				capabilities: { tools: {}, resources: {}, prompts: {} },
				serverInfo: { name: "todo-app-mcp", version: "1.1.0" },
			});

		case "ping":
			return ok(id, {});

		case "tools/list":
			return ok(id, { tools: MCP_TOOLS });

		case "tools/call": {
			const name = typeof params.name === "string" ? params.name : "";
			if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
				return fail(
					id,
					-32602,
					"Invalid params: arguments must be a JSON object",
				);
			}
			const args = isPlainObject(params.arguments) ? params.arguments : {};

			if (
				isReadOnly &&
				([
					"todo_create_task",
					"todo_complete_task",
					"todo_record_blocker",
					"todo_upsert_constraint",
				].includes(name) ||
					(name === "todo_weekly_review" && Boolean(args.saveMemory)))
			) {
				return ok(
					id,
					textResult(
						{
							code: "READ_ONLY_MODE",
							error: `只读模式已开启，禁止执行写操作 ${name}`,
						},
						true,
					),
				);
			}

			try {
				if (name === "todo_list_tasks") {
					let tasks = await ctx.repo.listTasks(ctx.userId);
					if (typeof args.completed === "boolean") {
						tasks = tasks.filter((t) => t.completed === args.completed);
					}
					const limit = Math.max(
						1,
						Math.min(MAX_LIST_ITEMS, Number(args.limit) || MAX_LIST_ITEMS),
					);
					const capped = tasks.slice(0, limit);
					return ok(id, textResult({ count: tasks.length, tasks: capped }));
				}

				if (name === "todo_create_task") {
					const err = combineErrors([
						checkTitle(args.title),
						args.description !== undefined
							? checkDescription(args.description)
							: null,
						args.priority !== undefined ? checkPriority(args.priority) : null,
						args.dueDate !== undefined ? checkDueDate(args.dueDate) : null,
					]);
					if (err) return ok(id, textResult({ error: err }, true));
					const texts = [
						args.title as string,
						...(typeof args.description === "string" ? [args.description] : []),
					];
					await assertTextAllowedForUser(ctx.userId, texts, ctx.securityDeps);
					const now = new Date().toISOString();
					const task: Task = {
						id: randomUUID(),
						title: args.title as string,
						completed: false,
						priority:
							(args.priority as Task["priority"] | undefined) ?? "medium",
						tagIds: [],
						createdAt: now,
						updatedAt: now,
						recurrence: "once",
						...(typeof args.description === "string"
							? { description: args.description }
							: {}),
						...(typeof args.dueDate === "string"
							? { dueDate: args.dueDate }
							: {}),
					};
					return ok(
						id,
						textResult(await ctx.repo.createTask(ctx.userId, task)),
					);
				}

				if (name === "todo_complete_task") {
					const taskId =
						typeof args.taskId === "string" ? args.taskId.trim() : "";
					if (hasPostgres() && !UUID_RE.test(taskId)) {
						return ok(
							id,
							textResult({ error: "invalid taskId (expected UUID)" }, true),
						);
					}
					const completed =
						typeof args.completed === "boolean" ? args.completed : true;
					const daily = await ctx.repo.setDailyCompletion(
						ctx.userId,
						taskId,
						completed,
					);
					if (daily.status === "ok") return ok(id, textResult(daily.task));
					if (daily.status === "not_found") {
						return ok(
							id,
							textResult({ error: `task not found: ${taskId}` }, true),
						);
					}
					const updated = await ctx.repo.updateTask(ctx.userId, taskId, {
						completed,
					});
					if (!updated)
						return ok(
							id,
							textResult({ error: `task not found: ${taskId}` }, true),
						);
					return ok(id, textResult(updated));
				}

				if (name === "todo_record_blocker") {
					const taskId =
						typeof args.taskId === "string" ? args.taskId.trim() : "";
					if (hasPostgres() && !UUID_RE.test(taskId)) {
						return ok(
							id,
							textResult({ error: "invalid taskId (expected UUID)" }, true),
						);
					}
					const reasonCode = args.reasonCode as BlockerReasonCode;
					const note = typeof args.note === "string" ? args.note : undefined;
					if (note)
						await assertTextAllowedForUser(
							ctx.userId,
							[note],
							ctx.securityDeps,
						);
					const log = await recordTaskBlocker(ctx.repo, ctx.userId, taskId, {
						reasonCode,
						note,
					});
					return ok(id, textResult(log));
				}

				if (name === "todo_today_focus") {
					return ok(
						id,
						textResult(await buildTodayFocus(ctx.repo, ctx.userId)),
					);
				}

				if (name === "todo_diagnose_plan") {
					if (!hasPostgres()) {
						return ok(
							id,
							textResult(
								{ error: "当前为本地模式，暂不支持目标计划诊断" },
								true,
							),
						);
					}
					const runId = typeof args.runId === "string" ? args.runId : "";
					if (!UUID_RE.test(runId)) {
						return ok(
							id,
							textResult({ error: "invalid runId (expected UUID)" }, true),
						);
					}
					return ok(
						id,
						textResult(await diagnosePlanRun(ctx.repo, ctx.userId, runId)),
					);
				}

				if (name === "todo_get_execution_trace") {
					const runId = typeof args.runId === "string" ? args.runId.trim() : "";
					if (!UUID_RE.test(runId)) {
						return ok(
							id,
							textResult({ error: "invalid runId (expected UUID)" }, true),
						);
					}
					const pgUid = normalizePgUserId(ctx.userId);
					if (!hasPostgres() || !pgUid) {
						return ok(
							id,
							textResult({
								untrustedDataNotice: DATA_FENCE,
								items: [],
								note: "当前为本地模式，未连云库",
							}),
						);
					}
					const scope = args.scope === "chat" ? "chat" : "plan";
					if (scope === "chat") {
						const [steps, effects] = await Promise.all([
							withRetry(
								(sql) => sql`
								SELECT e.step, e.status, e.duration_ms, e.model, e.error_code, e.created_at
								FROM chat_step_events e
								INNER JOIN chat_turns t ON t.id = e.run_id
								WHERE e.run_id = ${runId}::uuid AND t.user_id = ${pgUid}::uuid
								ORDER BY e.created_at ASC
								LIMIT 30`,
							) as Promise<Array<Record<string, unknown>>>,
							withRetry(
								(sql) => sql`
								SELECT e.tool_call_id, e.tool_name, e.resource_id, e.result, e.created_at
								FROM chat_tool_effects e
								INNER JOIN chat_turns t ON t.id = e.run_id
								WHERE e.run_id = ${runId}::uuid AND t.user_id = ${pgUid}::uuid
								ORDER BY e.created_at ASC
								LIMIT 30`,
							) as Promise<Array<Record<string, unknown>>>,
						]);
						return ok(
							id,
							textResult({
								untrustedDataNotice: DATA_FENCE,
								scope: "chat",
								runId,
								items: [
									...steps.map((s) => ({ type: "step", ...s })),
									...effects.map((e) => ({
										type: "effect",
										toolCallId: e.tool_call_id,
										toolName: e.tool_name,
										resourceId: e.resource_id,
										resultSummary: sanitizeSnippet(
											JSON.stringify(e.result ?? {}),
										),
									})),
								],
							}),
						);
					}

					const rows = (await withRetry(
						(sql) => sql`
						SELECT e.step, e.status, e.duration_ms, e.model, e.error_code, e.created_at
						FROM plan_step_events e
						INNER JOIN plan_runs r ON r.id = e.run_id
						WHERE e.run_id = ${runId}::uuid AND r.user_id = ${pgUid}::uuid
						ORDER BY e.created_at ASC
						LIMIT 30`,
					)) as Array<Record<string, unknown>>;
					return ok(
						id,
						textResult({
							untrustedDataNotice: DATA_FENCE,
							scope: "plan",
							runId,
							items: rows,
						}),
					);
				}

				if (name === "todo_weekly_review") {
					return ok(
						id,
						textResult(
							await buildWeeklyReview(ctx.repo, ctx.userId, {
								saveMemory: !isReadOnly && args.saveMemory === true,
							}),
						),
					);
				}

				if (name === "todo_search_kb") {
					const query = typeof args.query === "string" ? args.query.trim() : "";
					if (!query)
						return ok(id, textResult({ error: "query required" }, true));
					const pgUid = normalizePgUserId(ctx.userId);
					if (!hasPostgres() || !pgUid) {
						return ok(
							id,
							textResult({
								untrustedDataNotice: DATA_FENCE,
								items: [],
								note: "当前为本地模式，未连云库",
							}),
						);
					}
					const started = Date.now();
					const { apiKey, usedCloudQuota, usedSharedKey } =
						await resolveMcpSearchKey(ctx, "rag");
					const limit = Math.max(
						1,
						Math.min(MAX_LIST_ITEMS, Number(args.limit) || 4),
					);
					const hits = await hybridSearch(
						"kb",
						{ apiKey, userId: pgUid, query },
						limit,
					);
					if (usedCloudQuota) {
						await recordAiUsage({
							userId: ctx.userId,
							feature: "embed",
							model: process.env.AI_EMBED_MODEL ?? "text-embedding-v4",
							usedSharedKey,
							tokensIn: Math.max(1, Math.ceil(query.length / 2)),
							tokensOut: 0,
							latencyMs: Date.now() - started,
							status: "ok",
						});
					}
					return ok(
						id,
						textResult({
							untrustedDataNotice: DATA_FENCE,
							items: hits.map((h) => ({
								...(h.title ? { title: sanitizeSnippet(h.title) } : {}),
								...(h.sourceRef
									? { sourceRef: sanitizeSnippet(h.sourceRef) }
									: {}),
								content: sanitizeSnippet(h.content),
							})),
						}),
					);
				}

				if (name === "todo_recall_memory") {
					const pgUid = normalizePgUserId(ctx.userId);
					if (!hasPostgres() || !pgUid) {
						return ok(
							id,
							textResult({ items: [], note: "当前为本地模式，未连云库" }),
						);
					}
					const query = typeof args.query === "string" ? args.query.trim() : "";
					const limit = Math.max(
						1,
						Math.min(MAX_LIST_ITEMS, Number(args.limit) || 20),
					);
					if (query) {
						const started = Date.now();
						const { apiKey, usedCloudQuota, usedSharedKey } =
							await resolveMcpSearchKey(ctx, "rag");
						const hits = await hybridSearch(
							"memory",
							{ apiKey, userId: pgUid, query },
							limit,
						);
						if (usedCloudQuota) {
							await recordAiUsage({
								userId: ctx.userId,
								feature: "embed",
								model: process.env.AI_EMBED_MODEL ?? "text-embedding-v4",
								usedSharedKey,
								tokensIn: Math.max(1, Math.ceil(query.length / 2)),
								tokensOut: 0,
								latencyMs: Date.now() - started,
								status: "ok",
							});
						}
						return ok(
							id,
							textResult({
								untrustedDataNotice: DATA_FENCE,
								items: hits.map((h) => ({
									content: sanitizeSnippet(h.content),
								})),
							}),
						);
					}
					const items = await new MemoryRepo().list(pgUid, { limit });
					return ok(
						id,
						textResult({
							items: items.map((m) => ({
								...m,
								content: sanitizeSnippet(m.content),
							})),
						}),
					);
				}

				if (name === "todo_recall_raw_evidence") {
					const query = typeof args.query === "string" ? args.query.trim() : "";
					if (!query)
						return ok(id, textResult({ error: "query required" }, true));
					const pgUid = normalizePgUserId(ctx.userId);
					if (!hasPostgres() || !pgUid) {
						return ok(
							id,
							textResult({
								untrustedDataNotice: DATA_FENCE,
								items: [],
								note: "当前为本地模式，未连云库",
							}),
						);
					}
					const sessionId =
						typeof args.sessionId === "string" && UUID_RE.test(args.sessionId)
							? args.sessionId
							: null;
					const limit = Math.max(
						1,
						Math.min(MAX_LIST_ITEMS, Number(args.limit) || 6),
					);
					const kwList = extractSearchKeywords(query, 8);
					const patterns = (
						kwList.length > 0 ? kwList : [query.slice(0, 32)]
					).map((w) => likePattern(w));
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
							sessionId: string;
							role: string;
							content: string;
							createdAt: string;
						}
					>();
					for (const r of rows) {
						const rowId = r.id as string;
						if (!dedup.has(rowId)) {
							dedup.set(rowId, {
								id: rowId,
								sessionId: r.session_id as string,
								role: r.role as string,
								content: String(r.content ?? ""),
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
							content: sanitizeSnippet(d.content),
							createdAt: d.createdAt,
						};
					});
					return ok(id, textResult({ untrustedDataNotice: DATA_FENCE, items }));
				}

				if (name === "todo_upsert_constraint") {
					const rawContent =
						typeof args.content === "string" ? args.content.trim() : "";
					if (!rawContent || rawContent.length > 500) {
						return ok(
							id,
							textResult({ error: "content 必须是 1~500 字非空字符串" }, true),
						);
					}
					const gate = inspectMemoryWrite(rawContent);
					if (!gate.allowed) {
						return ok(
							id,
							textResult({ error: "记忆内容包含越权或无效指令，已拦截" }, true),
						);
					}
					const content = gate.sanitizedContent;
					const kind: MemoryKind =
						args.kind === "fact" ||
						args.kind === "preference" ||
						args.kind === "observation" ||
						args.kind === "recap"
							? args.kind
							: "preference";
					await assertTextAllowedForUser(
						ctx.userId,
						[content],
						ctx.securityDeps,
					);
					const pgUid = normalizePgUserId(ctx.userId);
					if (!hasPostgres() || !pgUid) {
						return ok(
							id,
							textResult(
								{ error: "当前为本地模式，记忆持久化需要 PostgreSQL" },
								true,
							),
						);
					}
					let embedding: number[] | null = null;
					const { apiKey, usedSharedKey } = await resolveMcpSearchKey(
						ctx,
						"rag",
					).catch(() => ({
						apiKey: "",
						usedCloudQuota: false,
						usedSharedKey: false,
					}));
					if (
						resolveRagProviderMode({ apiKey }).mode === "live_dashscope" &&
						apiKey.trim()
					) {
						const embedModel =
							process.env.AI_EMBED_MODEL ?? "text-embedding-v4";
						const started = Date.now();
						try {
							const [vec] = await embed(apiKey, [content]);
							embedding = vec ?? null;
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
							embedding = null;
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
					const outcome = await new MemoryRepo().create(pgUid, {
						kind,
						content,
						contentHash: sha256Hex(content),
						embedding,
						confidence: 0.95,
						source: "user_explicit",
					});
					return ok(id, textResult(outcome));
				}

				return fail(id, -32601, `Unknown tool: ${name}`);
			} catch (err) {
				return ok(
					id,
					textResult(
						{ error: err instanceof Error ? err.message : String(err) },
						true,
					),
				);
			}
		}

		case "resources/list":
			return ok(id, {
				resources: [
					{
						uri: "todo://tasks/open",
						name: "Open Tasks",
						mimeType: "application/json",
					},
					{
						uri: "todo://plans/active",
						name: "Active Goal Plans",
						mimeType: "application/json",
					},
					{
						uri: "todo://memories/recent",
						name: "Recent Memories",
						mimeType: "application/json",
					},
					{
						uri: "todo://memories/constraints",
						name: "Active Hard Constraints",
						mimeType: "application/json",
					},
					{
						uri: "todo://execution/blockers",
						name: "Recent Task Blockers",
						mimeType: "application/json",
					},
				],
			});

		case "resources/read": {
			try {
				const uri = typeof params.uri === "string" ? params.uri : "";
				const pgUid = normalizePgUserId(ctx.userId);
				if (uri === "todo://tasks/open") {
					const open = (await ctx.repo.listTasks(ctx.userId))
						.filter((t) => !t.completed)
						.slice(0, MAX_LIST_ITEMS);
					return ok(id, {
						contents: [
							{
								uri,
								mimeType: "application/json",
								text: boundedJsonText(open),
							},
						],
					});
				}
				if (uri === "todo://plans/active") {
					const plans =
						hasPostgres() && pgUid
							? (await new PlanRepo().list(pgUid).catch(() => []))
									.slice(0, MAX_LIST_ITEMS)
									.map((p) => {
										const safe = {
											...(p as unknown as Record<string, unknown>),
										};
										delete safe.leaseToken;
										delete safe.leaseExpiresAt;
										return safe;
									})
							: [];
					return ok(id, {
						contents: [
							{
								uri,
								mimeType: "application/json",
								text: boundedJsonText(plans),
							},
						],
					});
				}
				if (uri === "todo://memories/recent") {
					const memories =
						hasPostgres() && pgUid
							? await new MemoryRepo()
									.list(pgUid, { limit: 20 })
									.catch(() => [])
							: [];
					return ok(id, {
						contents: [
							{
								uri,
								mimeType: "application/json",
								text: boundedJsonText(memories),
							},
						],
					});
				}
				if (uri === "todo://memories/constraints") {
					const constraints =
						hasPostgres() && pgUid
							? (
									await new MemoryRepo()
										.listActiveGoverned(pgUid, MAX_LIST_ITEMS)
										.catch(() => [])
								).filter((m) => m.priority === "hard")
							: [];
					return ok(id, {
						contents: [
							{
								uri,
								mimeType: "application/json",
								text: boundedJsonText(constraints),
							},
						],
					});
				}
				if (uri === "todo://execution/blockers") {
					const blockers = (
						await listTaskBlockers(ctx.userId).catch(() => [])
					).slice(0, MAX_LIST_ITEMS);
					return ok(id, {
						contents: [
							{
								uri,
								mimeType: "application/json",
								text: boundedJsonText(blockers),
							},
						],
					});
				}
				return fail(id, -32002, `Resource not found: ${uri}`);
			} catch (err) {
				return fail(
					id,
					-32603,
					err instanceof Error ? err.message : "Internal error",
				);
			}
		}

		case "prompts/list":
			return ok(id, {
				prompts: listAllSkills().map((s) => ({
					name: s.id,
					description: s.description,
					arguments: [
						{
							name: "goal",
							description: "Optional user goal or context",
							required: false,
						},
					],
				})),
			});

		case "prompts/get": {
			const name = typeof params.name === "string" ? params.name : "";
			const skill = getSkillById(name);
			if (!skill) return fail(id, -32602, `Unknown prompt/skill: ${name}`);
			if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
				return fail(
					id,
					-32602,
					"Invalid params: arguments must be a JSON object",
				);
			}
			const args = isPlainObject(params.arguments) ? params.arguments : {};
			const goal =
				typeof args.goal === "string" && args.goal.trim()
					? `\n用户目标：${args.goal}`
					: "";
			return ok(id, {
				description: skill.description,
				messages: [
					{
						role: "user",
						content: { type: "text", text: `${skill.sopPrompt}${goal}` },
					},
				],
			});
		}

		default:
			return fail(id, -32601, `Method not found: ${method}`);
	}
}
