/**
 * Drizzle ORM Schema — 从 schema.sql 手动转换的单一真源。
 *
 * 设计原则：
 * - 精确反映 schema.sql 中所有业务表的列、类型、约束、默认值
 * - pgvector 的 vector(1024) 用 customType 定义（drizzle-orm 0.45 无内置支持）
 * - GENERATED ALWAYS AS IDENTITY（chat_messages.seq）用 .identity() 表达
 * - 外键关系用 references() 声明，支持 Drizzle relational queries
 * - 本文件仅作类型定义与迁移源，不产生运行时副作用
 */
import { sql } from 'drizzle-orm';
import {
	bigint,
	boolean,
	check,
	customType,
	index,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	real,
	text,
	timestamp,
	unique,
	uuid,
	varchar,
} from 'drizzle-orm/pg-core';

/* --- pgvector custom type ------------------------------------------------- */

/** pgvector 扩展的 vector(N) 列类型；需先 CREATE EXTENSION IF NOT EXISTS vector */
const vector = customType<{ data: number[]; driverData: string; config: { dimensions: number } }>({
	dataType(config) {
		return `vector(${config?.dimensions ?? 1024})`;
	},
	toDriver(value: number[]): string {
		return `[${value.join(',')}]`;
	},
	fromDriver(value: string): number[] {
		return JSON.parse(value) as number[];
	},
});

/* --- users ---------------------------------------------------------------- */

export const users = pgTable('users', {
	id: uuid('id').primaryKey(),
	username: text('username').notNull().unique(),
	passwordHash: text('password_hash').notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	displayName: text('display_name'),
	motto: text('motto'),
	avatar: text('avatar'),
	dashscopeKeyEnc: text('dashscope_key_enc'),
	lastCareAt: timestamp('last_care_at', { withTimezone: true }),
	wxOpenid: varchar('wx_openid', { length: 64 }).unique(),
});

/* --- tags ----------------------------------------------------------------- */

export const tags = pgTable(
	'tags',
	{
		id: uuid('id').primaryKey(),
		userId: uuid('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		name: text('name').notNull(),
		color: text('color'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		unique('tags_user_id_name_unique').on(table.userId, table.name),
		index('idx_tags_user').on(table.userId),
	],
);

/* --- tasks ---------------------------------------------------------------- */

export const tasks = pgTable(
	'tasks',
	{
		id: uuid('id').primaryKey(),
		userId: uuid('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		title: text('title').notNull(),
		description: text('description'),
		completed: boolean('completed').notNull().default(false),
		priority: text('priority').notNull().default('medium'),
		recurrence: text('recurrence').notNull().default('once'),
		dueDate: text('due_date'),
		tagIds: uuid('tag_ids').array().notNull().default(sql`'{}'`),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		check('tasks_priority_check', sql`${table.priority} IN ('low', 'medium', 'high')`),
		check('tasks_recurrence_check', sql`${table.recurrence} IN ('once', 'daily')`),
		index('idx_tasks_user').on(table.userId),
	],
);

/* --- task_completions ----------------------------------------------------- */

export const taskCompletions = pgTable(
	'task_completions',
	{
		taskId: uuid('task_id')
			.notNull()
			.references(() => tasks.id, { onDelete: 'cascade' }),
		userId: uuid('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		day: text('day').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		primaryKey({ name: 'task_completions_pkey', columns: [table.taskId, table.day] }),
		index('idx_task_completions_user_day').on(table.userId, table.day, table.taskId),
	],
);

/* --- kb_items ------------------------------------------------------------- */

export const kbItems = pgTable(
	'kb_items',
	{
		id: uuid('id').primaryKey(),
		userId: uuid('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		title: text('title'),
		content: text('content').notNull(),
		source: text('source').notNull(),
		sourceRef: text('source_ref'),
		contentHash: text('content_hash').notNull(),
		embedding: vector('embedding', { dimensions: 1024 }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		check('kb_items_source_check', sql`${table.source} IN ('note', 'pdf', 'task', 'image')`),
		unique('kb_items_user_id_content_hash_unique').on(table.userId, table.contentHash),
		index('idx_kb_user').on(table.userId),
	],
);

/* --- chat_sessions -------------------------------------------------------- */

export const chatSessions = pgTable(
	'chat_sessions',
	{
		id: uuid('id').primaryKey(),
		userId: uuid('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		title: text('title'),
		summary: text('summary'),
		msgCount: integer('msg_count').notNull().default(0),
		lastActiveAt: timestamp('last_active_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [index('idx_chat_sessions_user').on(table.userId, table.lastActiveAt)],
);

/* --- chat_messages -------------------------------------------------------- */

export const chatMessages = pgTable(
	'chat_messages',
	{
		id: uuid('id').primaryKey(),
		sessionId: uuid('session_id')
			.notNull()
			.references(() => chatSessions.id, { onDelete: 'cascade' }),
		role: text('role').notNull(),
		content: text('content').notNull(),
		toolCalls: jsonb('tool_calls'),
		usageDetails: jsonb('usage_details'),
		tokensIn: integer('tokens_in'),
		tokensOut: integer('tokens_out'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		seq: bigint('seq', { mode: 'number' }).notNull().generatedAlwaysAsIdentity(),
	},
	(table) => [
		check('chat_messages_role_check', sql`${table.role} IN ('user', 'assistant', 'tool')`),
		index('idx_chat_messages_session').on(table.sessionId, table.createdAt),
	],
);

/* --- user_memories -------------------------------------------------------- */

export const userMemories = pgTable(
	'user_memories',
	{
		id: uuid('id').primaryKey(),
		userId: uuid('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		kind: text('kind').notNull(),
		content: text('content').notNull(),
		contentHash: text('content_hash').notNull(),
		embedding: vector('embedding', { dimensions: 1024 }),
		confidence: real('confidence'),
		priority: text('priority').notNull().default('normal'),
		status: text('status').notNull().default('active'),
		topicKey: text('topic_key'),
		expiresAt: timestamp('expires_at', { withTimezone: true }),
		supersedesId: uuid('supersedes_id'),
		source: text('source').notNull().default('agent'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		check(
			'user_memories_kind_check',
			sql`${table.kind} IN ('fact', 'preference', 'observation', 'recap')`,
		),
		check('user_memories_priority_check', sql`${table.priority} IN ('hard', 'normal', 'low')`),
		check(
			'user_memories_status_check',
			sql`${table.status} IN ('active', 'superseded', 'expired')`,
		),
		check(
			'user_memories_source_check',
			sql`${table.source} IN ('user_explicit', 'agent', 'blocker_feedback', 'plan_edit')`,
		),
		unique('user_memories_user_id_content_hash_unique').on(table.userId, table.contentHash),
		index('idx_user_memories_user').on(table.userId),
	],
);

/* --- recoverable goal and legacy weekly plans ----------------------------- */

export const planRuns = pgTable(
	'plan_runs',
	{
		id: uuid('id').primaryKey(),
		userId: uuid('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		sessionId: uuid('session_id').references(() => chatSessions.id, { onDelete: 'set null' }),
		requestHash: text('request_hash').notNull(),
		goal: text('goal').notNull(),
		model: text('model').notNull(),
		weekStart: text('week_start'),
		kind: text('kind').notNull().default('weekly_legacy'),
		targetDate: text('target_date'),
		draftVersion: integer('draft_version').notNull().default(1),
		status: text('status').notNull(),
		draft: jsonb('draft'),
		approved: jsonb('approved'),
		leaseToken: uuid('lease_token'),
		leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
		errorCode: text('error_code'),
		errorMessage: text('error_message'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		check(
			'plan_runs_status_check',
			sql`${table.status} IN ('generating','awaiting_approval','executing','failed','completed','rejected')`,
		),
		check('plan_runs_kind_check', sql`${table.kind} IN ('goal','weekly_legacy')`),
		index('idx_plan_runs_user_session').on(table.userId, table.sessionId, table.createdAt),
	],
);

export const planTaskEffects = pgTable(
	'plan_task_effects',
	{
		runId: uuid('run_id')
			.notNull()
			.references(() => planRuns.id, { onDelete: 'cascade' }),
		itemId: uuid('item_id').notNull(),
		taskId: uuid('task_id').notNull().unique(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [primaryKey({ columns: [table.runId, table.itemId] })],
);

export const planStepEvents = pgTable(
	'plan_step_events',
	{
		id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
		runId: uuid('run_id')
			.notNull()
			.references(() => planRuns.id, { onDelete: 'cascade' }),
		step: text('step').notNull(),
		status: text('status').notNull(),
		durationMs: integer('duration_ms').notNull().default(0),
		model: text('model'),
		tokensIn: integer('tokens_in'),
		tokensOut: integer('tokens_out'),
		errorCode: text('error_code'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [index('idx_plan_step_events_run').on(table.runId, table.createdAt)],
);

/* --- durable chat turns and tool effects --------------------------------- */

export const chatTurns = pgTable(
	'chat_turns',
	{
		id: uuid('id').primaryKey(),
		userId: uuid('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		clientTurnId: uuid('client_turn_id'),
		sessionId: uuid('session_id').references(() => chatSessions.id, { onDelete: 'set null' }),
		requestHash: text('request_hash').notNull(),
		status: text('status').notNull(),
		leaseToken: uuid('lease_token'),
		leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
		result: jsonb('result'),
		errorCode: text('error_code'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		unique('chat_turns_user_id_client_turn_id_unique').on(table.userId, table.clientTurnId),
		check(
			'chat_turns_status_check',
			sql`${table.status} IN ('running','failed','completed','outcome_unknown')`,
		),
		index('idx_chat_turns_session').on(table.userId, table.sessionId, table.createdAt),
	],
);

export const chatToolEffects = pgTable(
	'chat_tool_effects',
	{
		runId: uuid('run_id')
			.notNull()
			.references(() => chatTurns.id, { onDelete: 'cascade' }),
		toolCallId: text('tool_call_id').notNull(),
		toolName: text('tool_name').notNull(),
		resourceId: uuid('resource_id').notNull(),
		result: jsonb('result').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [primaryKey({ columns: [table.runId, table.toolCallId] })],
);

export const chatStepEvents = pgTable(
	'chat_step_events',
	{
		id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
		runId: uuid('run_id')
			.notNull()
			.references(() => chatTurns.id, { onDelete: 'cascade' }),
		step: text('step').notNull(),
		status: text('status').notNull(),
		durationMs: integer('duration_ms').notNull().default(0),
		model: text('model'),
		tokensIn: integer('tokens_in'),
		tokensOut: integer('tokens_out'),
		errorCode: text('error_code'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [index('idx_chat_step_events_run').on(table.runId, table.createdAt)],
);

/* --- production usage ledger, feedback & execution logs ------------------ */

export const aiUsageLedger = pgTable(
	'ai_usage_ledger',
	{
		id: uuid('id').primaryKey(),
		userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
		feature: text('feature').notNull(),
		model: text('model').notNull(),
		usedSharedKey: boolean('used_shared_key').notNull().default(false),
		tokensIn: integer('tokens_in').notNull().default(0),
		tokensOut: integer('tokens_out').notNull().default(0),
		costMicros: bigint('cost_micros', { mode: 'number' }).notNull().default(0),
		latencyMs: integer('latency_ms').notNull().default(0),
		status: text('status').notNull(),
		errorCode: text('error_code'),
		requestId: text('request_id'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		check('ai_usage_ledger_status_check', sql`${table.status} IN ('ok','failed','degraded')`),
		index('idx_ai_usage_user_day').on(table.userId, table.createdAt),
	],
);

export const userFeedback = pgTable(
	'user_feedback',
	{
		id: uuid('id').primaryKey(),
		userId: uuid('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		category: text('category').notNull(),
		content: text('content').notNull(),
		contextJson: jsonb('context_json'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		check(
			'user_feedback_category_check',
			sql`${table.category} IN ('bug','ai_quality','feature','privacy','other')`,
		),
		index('idx_user_feedback_user').on(table.userId, table.createdAt),
	],
);

export const taskExecutionLogs = pgTable(
	'task_execution_logs',
	{
		id: uuid('id').primaryKey(),
		taskId: uuid('task_id')
			.notNull()
			.references(() => tasks.id, { onDelete: 'cascade' }),
		userId: uuid('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		reasonCode: text('reason_code').notNull(),
		note: text('note'),
		day: text('day').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		check(
			'task_execution_logs_reason_check',
			sql`${table.reasonCode} IN ('too_big','blocked','time_conflict','low_energy','unclear','other')`,
		),
		index('idx_task_exec_logs_user_day').on(table.userId, table.day),
	],
);

/* --- Type exports --------------------------------------------------------- */

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Tag = typeof tags.$inferSelect;
export type NewTag = typeof tags.$inferInsert;
export type Task = typeof tasks.$inferSelect;
export type NewTask = typeof tasks.$inferInsert;
export type TaskCompletion = typeof taskCompletions.$inferSelect;
export type NewTaskCompletion = typeof taskCompletions.$inferInsert;
export type KbItem = typeof kbItems.$inferSelect;
export type NewKbItem = typeof kbItems.$inferInsert;
export type ChatSession = typeof chatSessions.$inferSelect;
export type NewChatSession = typeof chatSessions.$inferInsert;
export type ChatMessage = typeof chatMessages.$inferSelect;
export type NewChatMessage = typeof chatMessages.$inferInsert;
export type UserMemory = typeof userMemories.$inferSelect;
export type NewUserMemory = typeof userMemories.$inferInsert;
export type PlanRun = typeof planRuns.$inferSelect;
export type PlanTaskEffect = typeof planTaskEffects.$inferSelect;
export type PlanStepEvent = typeof planStepEvents.$inferSelect;
export type ChatTurn = typeof chatTurns.$inferSelect;
export type ChatToolEffect = typeof chatToolEffects.$inferSelect;
export type ChatStepEvent = typeof chatStepEvents.$inferSelect;
export type AiUsageLedgerRow = typeof aiUsageLedger.$inferSelect;
export type UserFeedbackRow = typeof userFeedback.$inferSelect;
export type TaskExecutionLogRow = typeof taskExecutionLogs.$inferSelect;
