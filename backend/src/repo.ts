import { randomUUID } from 'node:crypto';
import type { Tag, Task } from '@todo/shared';
import { LOCAL_USER_ID, getSql, withRetry } from './db.js';
import { db, saveDb } from './store.js';

export interface TagUpdateFields {
	name?: string;
	/** 键存在且为 null → 清除颜色 */
	color?: string | null;
}

export interface TaskUpdateFields {
	title?: string;
	/** 键存在且为 null → 清除描述 */
	description?: string | null;
	completed?: boolean;
	priority?: 'low' | 'medium' | 'high';
	/** 键存在且为 null → 清除截止日期 */
	dueDate?: string | null;
	tagIds?: string[];
}

/** 个人信息 PATCH 语义：键存在才更新，null 清除 */
export interface ProfileUpdateFields {
	displayName?: string | null;
	motto?: string | null;
	/** dataUrl 字符串（含前缀）；null 清除头像 */
	avatar?: string | null;
}

/** getProfile 返回体：不含 avatar 本体（大图不进列表接口） */
export interface ProfileView {
	displayName: string | null;
	motto: string | null;
	hasAvatar: boolean;
}

export interface StoredUser {
	id: string;
	username: string;
	passwordHash: string;
	createdAt: string;
}

export interface CreateTagOutcome {
	tag?: Tag;
	/** true 表示 (user, name) 唯一约束冲突（重名） */
	duplicate: boolean;
}

export interface UpdateTagOutcome {
	tag?: Tag;
	duplicate: boolean;
}

/** 数据访问契约：阶段 1 由 PostgresRepo / JsonRepo 双实现 */
export interface TodoRepo {
	listTasks(userId: string): Promise<Task[]>;
	createTask(userId: string, task: Task): Promise<Task>;
	updateTask(userId: string, taskId: string, fields: TaskUpdateFields): Promise<Task | null>;
	deleteTask(userId: string, taskId: string): Promise<boolean>;

	listTags(userId: string): Promise<Tag[]>;
	createTag(userId: string, tag: Tag): Promise<CreateTagOutcome>;
	updateTag(userId: string, tagId: string, fields: TagUpdateFields): Promise<UpdateTagOutcome>;
	deleteTag(userId: string, tagId: string): Promise<boolean>;

	// AI 一期批量入库：单仓储往返写入多行（调用方已完成逐条校验）
	createTasks(userId: string, inputs: Task[]): Promise<Task[]>;

	// 阶段 2 鉴权使用，本阶段先建好
	findUserByUsername(username: string): Promise<StoredUser | null>;
	createUser(username: string, passwordHash: string): Promise<StoredUser>;

	// 二期阶段 1：个人信息 + 自带百炼 Key（密文）
	getProfile(userId: string): Promise<ProfileView | null>;
	getAvatar(userId: string): Promise<string | null>;
	updateProfile(userId: string, fields: ProfileUpdateFields): Promise<ProfileView | null>;
	getEncryptedAiKey(userId: string): Promise<string | null>;
	setEncryptedAiKey(userId: string, enc: string | null): Promise<void>;
}

/* -------------------------------- Postgres -------------------------------- */

type Row = Record<string, unknown>;

/** Postgres 唯一约束冲突错误码 */
const UNIQUE_VIOLATION = '23505';

function isUniqueViolation(err: unknown): boolean {
	return typeof err === 'object' && err !== null && (err as { code?: string }).code === UNIQUE_VIOLATION;
}

function toTask(row: Row): Task {
	const task: Task = {
		id: row.id as string,
		title: row.title as string,
		completed: row.completed as boolean,
		priority: row.priority as Task['priority'],
		tagIds: [...((row.tag_ids as string[] | null | undefined) ?? [])],
		createdAt: new Date(row.created_at as string).toISOString(),
		updatedAt: new Date(row.updated_at as string).toISOString(),
	};
	if (row.description !== null && row.description !== undefined) {
		task.description = row.description as string;
	}
	if (row.due_date !== null && row.due_date !== undefined) {
		task.dueDate = row.due_date as string;
	}
	return task;
}

function toTag(row: Row): Tag {
	const tag: Tag = {
		id: row.id as string,
		name: row.name as string,
		createdAt: new Date(row.created_at as string).toISOString(),
	};
	if (row.color !== null && row.color !== undefined) {
		tag.color = row.color as string;
	}
	return tag;
}

export class PostgresRepo implements TodoRepo {
	/** 阶段 1：'local' 映射为哨兵占位用户；阶段 2 起为真实用户 UUID 透传 */
	private pgUserId(userId: string): string {
		return userId === 'local' ? LOCAL_USER_ID : userId;
	}

	async listTasks(userId: string): Promise<Task[]> {
		const rows = (await withRetry((sql) => sql`SELECT * FROM tasks WHERE user_id = ${this.pgUserId(userId)}`)) as Row[];
		return rows.map(toTask);
	}

	async createTask(userId: string, task: Task): Promise<Task> {
		await withRetry((sql) => sql`
			INSERT INTO tasks (id, user_id, title, description, completed, priority, due_date, tag_ids, created_at, updated_at)
			VALUES (
				${task.id}, ${this.pgUserId(userId)}, ${task.title}, ${task.description ?? null},
				${task.completed}, ${task.priority}, ${task.dueDate ?? null}, ${task.tagIds},
				${task.createdAt}, ${task.updatedAt}
			)`);
		return task;
	}

	async createTasks(userId: string, inputs: Task[]): Promise<Task[]> {
		if (inputs.length === 0) return [];
		const pgUser = this.pgUserId(userId);
		// 单语句多行 INSERT（一次往返）：不用 sql.unsafe()（该路径实测静默不落库），全部参数化。
		// 用 unnest 展开平行数组；嵌套数组（uuid[][]）驱动会序列化成一维，
		// 故把每行 tagIds 在 JS 侧拼成 '{id1,id2}' 数组字面量再 ::uuid[] 转型。
		const ids = inputs.map((t) => t.id);
		const titles = inputs.map((t) => t.title);
		const descriptions = inputs.map((t) => t.description ?? null);
		const priorities = inputs.map((t) => t.priority);
		const dueDates = inputs.map((t) => t.dueDate ?? null);
		const tagLiterals = inputs.map((t) => `{${t.tagIds.join(',')}}`);
		const createdAt = new Date().toISOString();
		const stamps = inputs.map(() => createdAt);
		await withRetry((sql) => sql`
			INSERT INTO tasks (id, user_id, title, description, completed, priority, due_date, tag_ids, created_at, updated_at)
			SELECT u.id, ${pgUser}, u.title, u.description, false, u.priority, u.due_date, u.tag_ids::uuid[], u.created_at, u.created_at
			FROM unnest(
				${ids}::uuid[], ${titles}::text[], ${descriptions}::text[], ${priorities}::text[],
				${dueDates}::text[], ${tagLiterals}::text[], ${stamps}::timestamptz[]
			) AS u(id, title, description, priority, due_date, tag_ids, created_at)`);
		return inputs;
	}

	async updateTask(userId: string, taskId: string, fields: TaskUpdateFields): Promise<Task | null> {
		// ⚠️ 该环境下 sql.unsafe()（HTTP 路径）会静默不落库，故全部走 tagged template（WebSocket 路径）：
		// 先取当前行，在 JS 侧按 PATCH 语义合并（键存在才更新，null 清除），再整体 UPDATE 并刷新 updated_at
		const rows = (await withRetry((sql) => sql`SELECT * FROM tasks WHERE id = ${taskId} AND user_id = ${this.pgUserId(userId)}`)) as Row[];
		if (rows.length === 0) return null;
		const row = rows[0];

		const title = fields.title !== undefined ? fields.title : (row.title as string);
		const description = 'description' in fields
			? fields.description ?? null
			: ((row.description as string | null) ?? null);
		const completed = fields.completed !== undefined ? fields.completed : (row.completed as boolean);
		const priority = fields.priority !== undefined ? fields.priority : (row.priority as string);
		const dueDate = 'dueDate' in fields ? fields.dueDate ?? null : ((row.due_date as string | null) ?? null);
		const tagIds = fields.tagIds !== undefined ? fields.tagIds : [...((row.tag_ids as string[] | null) ?? [])];
		const updatedAt = new Date().toISOString();

		const updated = (await withRetry((sql) => sql`
			UPDATE tasks
			SET title = ${title}, description = ${description}, completed = ${completed},
				priority = ${priority}, due_date = ${dueDate}, tag_ids = ${tagIds}, updated_at = ${updatedAt}
			WHERE id = ${taskId} AND user_id = ${this.pgUserId(userId)}
			RETURNING *`)) as Row[];
		return updated.length > 0 ? toTask(updated[0]) : null;
	}

	async deleteTask(userId: string, taskId: string): Promise<boolean> {
		const rows = (await withRetry((sql) => sql`DELETE FROM tasks WHERE id = ${taskId} AND user_id = ${this.pgUserId(userId)} RETURNING id`)) as Row[];
		return rows.length > 0;
	}

	async listTags(userId: string): Promise<Tag[]> {
		const rows = (await withRetry((sql) => sql`SELECT * FROM tags WHERE user_id = ${this.pgUserId(userId)} ORDER BY created_at`)) as Row[];
		return rows.map(toTag);
	}

	async createTag(userId: string, tag: Tag): Promise<CreateTagOutcome> {
		try {
			await withRetry((sql) => sql`
				INSERT INTO tags (id, user_id, name, color, created_at)
				VALUES (${tag.id}, ${this.pgUserId(userId)}, ${tag.name}, ${tag.color ?? null}, ${tag.createdAt})`);
			return { tag, duplicate: false };
		} catch (err) {
			if (isUniqueViolation(err)) {
				return { duplicate: true };
			}
			throw err;
		}
	}

	async updateTag(userId: string, tagId: string, fields: TagUpdateFields): Promise<UpdateTagOutcome> {
		// 同 updateTask：全部走 tagged template，先取当前行再合并整体 UPDATE
		const rows = (await withRetry((sql) => sql`SELECT * FROM tags WHERE id = ${tagId} AND user_id = ${this.pgUserId(userId)}`)) as Row[];
		if (rows.length === 0) return { duplicate: false };
		const row = rows[0];

		const name = fields.name !== undefined ? fields.name : (row.name as string);
		const color = 'color' in fields ? fields.color ?? null : ((row.color as string | null) ?? null);

		try {
			const updated = (await withRetry((sql) => sql`
				UPDATE tags SET name = ${name}, color = ${color}
				WHERE id = ${tagId} AND user_id = ${this.pgUserId(userId)}
				RETURNING *`)) as Row[];
			return updated.length > 0 ? { tag: toTag(updated[0]), duplicate: false } : { duplicate: false };
		} catch (err) {
			if (isUniqueViolation(err)) {
				return { duplicate: true };
			}
			throw err;
		}
	}

	async deleteTag(userId: string, tagId: string): Promise<boolean> {
		const rows = (await withRetry((sql) => sql`DELETE FROM tags WHERE id = ${tagId} AND user_id = ${this.pgUserId(userId)} RETURNING id`)) as Row[];
		if (rows.length === 0) return false;
		// 删标签后同步从该用户所有任务的 tag_ids 中剔除
		await withRetry((sql) => sql`UPDATE tasks SET tag_ids = array_remove(tag_ids, ${tagId}) WHERE user_id = ${this.pgUserId(userId)}`);
		return true;
	}

	async findUserByUsername(username: string): Promise<StoredUser | null> {
		// 显式列清单：不带出 avatar / dashscope_key_enc（大字段与密文不进鉴权路径）
		const rows = (await withRetry((sql) => sql`
			SELECT id, username, password_hash, created_at
			FROM users WHERE username = ${username}`)) as Row[];
		if (rows.length === 0) return null;
		const row = rows[0];
		return {
			id: row.id as string,
			username: row.username as string,
			passwordHash: row.password_hash as string,
			createdAt: new Date(row.created_at as string).toISOString(),
		};
	}

	async createUser(username: string, passwordHash: string): Promise<StoredUser> {
		const id = randomUUID();
		const rows = (await withRetry((sql) => sql`
			INSERT INTO users (id, username, password_hash)
			VALUES (${id}, ${username}, ${passwordHash})
			RETURNING id, username, password_hash, created_at`)) as Row[];
		const row = rows[0];
		return {
			id: row.id as string,
			username: row.username as string,
			passwordHash: row.password_hash as string,
			createdAt: new Date(row.created_at as string).toISOString(),
		};
	}

	async getProfile(userId: string): Promise<ProfileView | null> {
		const rows = (await withRetry((sql) => sql`
			SELECT display_name, motto, avatar IS NOT NULL AS has_avatar
			FROM users WHERE id = ${this.pgUserId(userId)}`)) as Row[];
		if (rows.length === 0) return null;
		const row = rows[0];
		return {
			displayName: (row.display_name as string | null) ?? null,
			motto: (row.motto as string | null) ?? null,
			hasAvatar: Boolean(row.has_avatar),
		};
	}

	async getAvatar(userId: string): Promise<string | null> {
		const rows = (await withRetry((sql) => sql`
			SELECT avatar FROM users WHERE id = ${this.pgUserId(userId)}`)) as Row[];
		if (rows.length === 0) return null;
		return (rows[0].avatar as string | null) ?? null;
	}

	async updateProfile(userId: string, fields: ProfileUpdateFields): Promise<ProfileView | null> {
		// 同 updateTask 模式：先取当前行，在 JS 侧按 PATCH 语义合并（键存在才更新，null 清除），再整体 UPDATE
		const pgUser = this.pgUserId(userId);
		const rows = (await withRetry((sql) => sql`
			SELECT display_name, motto, avatar FROM users WHERE id = ${pgUser}`)) as Row[];
		if (rows.length === 0) return null;
		const row = rows[0];

		const displayName = 'displayName' in fields
			? fields.displayName ?? null
			: ((row.display_name as string | null) ?? null);
		const motto = 'motto' in fields
			? fields.motto ?? null
			: ((row.motto as string | null) ?? null);
		const avatar = 'avatar' in fields
			? fields.avatar ?? null
			: ((row.avatar as string | null) ?? null);

		await withRetry((sql) => sql`
			UPDATE users SET display_name = ${displayName}, motto = ${motto}, avatar = ${avatar}
			WHERE id = ${pgUser}`);
		return { displayName, motto, hasAvatar: avatar !== null };
	}

	async getEncryptedAiKey(userId: string): Promise<string | null> {
		const rows = (await withRetry((sql) => sql`
			SELECT dashscope_key_enc FROM users WHERE id = ${this.pgUserId(userId)}`)) as Row[];
		if (rows.length === 0) return null;
		return (rows[0].dashscope_key_enc as string | null) ?? null;
	}

	async setEncryptedAiKey(userId: string, enc: string | null): Promise<void> {
		await withRetry((sql) => sql`
			UPDATE users SET dashscope_key_enc = ${enc} WHERE id = ${this.pgUserId(userId)}`);
	}
}

/* ---------------------------------- JSON ---------------------------------- */

/** JsonRepo 的个人信息内存结构（可选字段缺省不崩） */
interface JsonProfile {
	displayName?: string | null;
	motto?: string | null;
	avatar?: string | null;
	dashscopeKeyEnc?: string | null;
}

/** 包装现有 store.ts 的内存 db + saveDb 落盘，userId 参数忽略（恒 'local'），行为与旧版完全一致 */
export class JsonRepo implements TodoRepo {
	/** 阶段 2 用户方法的内存占位（本阶段不会走 JsonRepo 鉴权） */
	private users: StoredUser[] = [];

	/** 个人信息 / 自带密钥的内存存储（不落盘，仅本地逃生门使用） */
	private profiles = new Map<string, JsonProfile>();

	async listTasks(_userId: string): Promise<Task[]> {
		return [...db.tasks];
	}

	async createTask(_userId: string, task: Task): Promise<Task> {
		db.tasks.push(task);
		await saveDb();
		return task;
	}

	async createTasks(_userId: string, inputs: Task[]): Promise<Task[]> {
		if (inputs.length === 0) return [];
		db.tasks.push(...inputs);
		await saveDb();
		return inputs;
	}

	async updateTask(_userId: string, taskId: string, fields: TaskUpdateFields): Promise<Task | null> {
		const task = db.tasks.find((t) => t.id === taskId);
		if (!task) return null;

		if (fields.title !== undefined) task.title = fields.title;
		if ('description' in fields) {
			if (fields.description == null) delete task.description;
			else task.description = fields.description;
		}
		if (fields.completed !== undefined) task.completed = fields.completed;
		if (fields.priority !== undefined) task.priority = fields.priority;
		if ('dueDate' in fields) {
			if (fields.dueDate == null) delete task.dueDate;
			else task.dueDate = fields.dueDate;
		}
		if (fields.tagIds !== undefined) task.tagIds = [...fields.tagIds];
		task.updatedAt = new Date().toISOString();

		await saveDb();
		return task;
	}

	async deleteTask(_userId: string, taskId: string): Promise<boolean> {
		const index = db.tasks.findIndex((t) => t.id === taskId);
		if (index === -1) return false;
		db.tasks.splice(index, 1);
		await saveDb();
		return true;
	}

	async listTags(_userId: string): Promise<Tag[]> {
		return [...db.tags];
	}

	async createTag(_userId: string, tag: Tag): Promise<CreateTagOutcome> {
		if (db.tags.some((t) => t.name === tag.name)) {
			return { duplicate: true };
		}
		db.tags.push(tag);
		await saveDb();
		return { tag, duplicate: false };
	}

	async updateTag(_userId: string, tagId: string, fields: TagUpdateFields): Promise<UpdateTagOutcome> {
		const tag = db.tags.find((t) => t.id === tagId);
		if (!tag) return { duplicate: false };

		if (fields.name !== undefined) {
			if (db.tags.some((t) => t.id !== tag.id && t.name === fields.name)) {
				return { duplicate: true };
			}
			tag.name = fields.name;
		}
		if ('color' in fields) {
			if (fields.color == null) delete tag.color;
			else tag.color = fields.color;
		}

		await saveDb();
		return { tag, duplicate: false };
	}

	async deleteTag(_userId: string, tagId: string): Promise<boolean> {
		const index = db.tags.findIndex((t) => t.id === tagId);
		if (index === -1) return false;

		const [removed] = db.tags.splice(index, 1);
		for (const task of db.tasks) {
			if (task.tagIds.includes(removed.id)) {
				task.tagIds = task.tagIds.filter((id) => id !== removed.id);
				task.updatedAt = new Date().toISOString();
			}
		}

		await saveDb();
		return true;
	}

	async findUserByUsername(username: string): Promise<StoredUser | null> {
		return this.users.find((u) => u.username === username) ?? null;
	}

	async createUser(username: string, passwordHash: string): Promise<StoredUser> {
		const user: StoredUser = {
			id: randomUUID(),
			username,
			passwordHash,
			createdAt: new Date().toISOString(),
		};
		this.users.push(user);
		return user;
	}

	async getProfile(userId: string): Promise<ProfileView | null> {
		const p = this.profiles.get(userId) ?? {};
		return {
			displayName: p.displayName ?? null,
			motto: p.motto ?? null,
			hasAvatar: typeof p.avatar === 'string' && p.avatar !== '',
		};
	}

	async getAvatar(userId: string): Promise<string | null> {
		return this.profiles.get(userId)?.avatar ?? null;
	}

	async updateProfile(userId: string, fields: ProfileUpdateFields): Promise<ProfileView | null> {
		const p = this.profiles.get(userId) ?? {};
		if ('displayName' in fields) p.displayName = fields.displayName ?? null;
		if ('motto' in fields) p.motto = fields.motto ?? null;
		if ('avatar' in fields) p.avatar = fields.avatar ?? null;
		this.profiles.set(userId, p);
		return {
			displayName: p.displayName ?? null,
			motto: p.motto ?? null,
			hasAvatar: typeof p.avatar === 'string' && p.avatar !== '',
		};
	}

	async getEncryptedAiKey(userId: string): Promise<string | null> {
		return this.profiles.get(userId)?.dashscopeKeyEnc ?? null;
	}

	async setEncryptedAiKey(userId: string, enc: string | null): Promise<void> {
		const p = this.profiles.get(userId) ?? {};
		p.dashscopeKeyEnc = enc;
		this.profiles.set(userId, p);
	}
}
