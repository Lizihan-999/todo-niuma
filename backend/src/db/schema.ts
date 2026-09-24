/**
 * Drizzle ORM Schema — 从 schema.sql 手动转换的单一真源。
 *
 * 设计原则：
 * - 精确反映 schema.sql 中所有 8 表的列、类型、约束、默认值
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
	integer,
	jsonb,
	pgTable,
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
	(table) => [unique('tags_user_id_name_unique').on(table.userId, table.name)],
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
	(table) => [unique('task_completions_pkey').on(table.taskId, table.day)],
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
	],
);

/* --- chat_sessions -------------------------------------------------------- */

export const chatSessions = pgTable('chat_sessions', {
	id: uuid('id').primaryKey(),
	userId: uuid('user_id')
		.notNull()
		.references(() => users.id, { onDelete: 'cascade' }),
	title: text('title'),
	summary: text('summary'),
	msgCount: integer('msg_count').notNull().default(0),
	lastActiveAt: timestamp('last_active_at', { withTimezone: true }).notNull().defaultNow(),
});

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
		tokensIn: integer('tokens_in'),
		tokensOut: integer('tokens_out'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		seq: bigint('seq', { mode: 'number' }).notNull().generatedAlwaysAsIdentity(),
	},
	(table) => [
		check('chat_messages_role_check', sql`${table.role} IN ('user', 'assistant', 'tool')`),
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
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		check(
			'user_memories_kind_check',
			sql`${table.kind} IN ('fact', 'preference', 'observation', 'recap')`,
		),
		unique('user_memories_user_id_content_hash_unique').on(table.userId, table.contentHash),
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