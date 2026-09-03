import { randomUUID } from 'node:crypto';
import type { Recurrence, Tag, Task } from '@todo/shared';
import { LOCAL_USER_ID, getSql, withRetry } from './db.js';
import { db, saveDb } from './store.js';
import { todayBeijing } from './beijing.js';
import { computeStreak, isDaily, STREAK_WINDOW_DAYS } from './daily.js';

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

/** setDailyCompletion 返回形态：区分三种结局，路由层据此决定响应 */
export interface DailyCompletionResult {
	/** 'ok' = 每日任务操作成功或幂等 no-op; 'not_found' = 任务不存在; 'not_daily' = 非每日任务（路由应走 updateTask） */
	status: 'ok' | 'not_found' | 'not_daily';
	/** status === 'ok' 时必有值：带派生 completed/doneToday/streak 的完整 Task */
	task?: Task;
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

	// 五期：每日任务打卡（单语句 CTE，1 次 Neon 往返完成校验+增删+回传派生结果）
	setDailyCompletion(userId: string, taskId: string, done: boolean): Promise<DailyCompletionResult>;
	// 五期：近 N 日有完成记录的去重任务数（供 care doneWeek 使用）
	countRecentCompletions(userId: string, sinceDay: string): Promise<number>;
}

/* -------------------------------- Postgres -------------------------------- */

type Row = Record<string, unknown>;

/** Postgres 唯一约束冲突错误码 */
const UNIQUE_VIOLATION = '23505';

function isUniqueViolation(err: unknown): boolean {
	return typeof err === 'object' && err !== null && (err as { code?: string }).code === UNIQUE_VIOLATION;
}

/** 计算 streak 窗口的起始日（today - STREAK_WINDOW_DAYS），用于 SQL 的 day > $2 过滤 */
function windowStartDay(today: string): string {
	const noonMs = Date.parse(`${today}T12:00:00+08:00`);
	return todayBeijing(noonMs - STREAK_WINDOW_DAYS * 24 * 3600 * 1000);
}

/**
 * JsonRepo（本地逃生门）侧的窗口裁剪（评审修复轮 M4）：与 PostgresRepo 的 SQL `day > ${wStart}`
 * 语义逐字一致（严格大于 windowStartDay(today)），使本地派生的 streak 同样封顶 STREAK_WINDOW_DAYS。
 * 只裁剪**参与计算**的日期；doneDates 存储本身完整保留、不丢历史。
 * streak 算法仍只有 daily.ts 的 computeStreak 一处，本函数不做任何连续性判定。
 */
function windowedDoneDays(days: string[], today: string): string[] {
	const wStart = windowStartDay(today);
	return days.filter((day) => day > wStart);
}

/**
 * toTask 的每日派生上下文：由调用方（listTasks / updateTask / setDailyCompletion）提供，
 * toTask 本身是纯映射函数，不发 DB 查询。
 */
interface DailyContext {
	days: string[];
	today: string;
}

/**
 * 行 → Task 映射咽喉（纯函数）。
 * - 始终挑列 recurrence（NOT NULL DEFAULT 'once'，旧行降级为 'once'）
 * - 当 isDaily 且提供了 dailyCtx 时：派生 completed / doneToday / streak
 * - 非 daily 时：三个派生键一律不出现（doneToday/streak 不赋值，completed 取列值），
 *   保证一次性任务响应体逐字节零回归
 */
function toTask(row: Row, dailyCtx?: DailyContext): Task {
	const recurrence = ((row.recurrence as string | null | undefined) ?? 'once') as Recurrence;
	const task: Task = {
		id: row.id as string,
		title: row.title as string,
		completed: row.completed as boolean,
		priority: row.priority as Task['priority'],
		tagIds: [...((row.tag_ids as string[] | null | undefined) ?? [])],
		createdAt: new Date(row.created_at as string).toISOString(),
		updatedAt: new Date(row.updated_at as string).toISOString(),
		recurrence,
	};
	if (row.description !== null && row.description !== undefined) {
		task.description = row.description as string;
	}
	if (row.due_date !== null && row.due_date !== undefined) {
		task.dueDate = row.due_date as string;
	}
	// 五期：每日任务派生 completed/doneToday/streak（非 daily 时这三键不出现，逐字节零回归）
	if (recurrence === 'daily' && dailyCtx) {
		const doneToday = dailyCtx.days.includes(dailyCtx.today);
		task.completed = doneToday;
		task.doneToday = doneToday;
		task.streak = computeStreak(dailyCtx.days, dailyCtx.today);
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

	/**
	 * 五期：单语句双 CTE，1 次 Neon 往返取回所有任务 + 近 STREAK_WINDOW_DAYS 天的完成历史。
	 * 照 ai/hybrid.ts:128-174 的多 CTE 样板，全参数化 + 外层 withRetry。
	 * LEFT JOIN 让无历史的任务产生一行 day=null，JS 侧按 task id 分组时过滤掉 null。
	 */
	async listTasks(userId: string): Promise<Task[]> {
		const pgUser = this.pgUserId(userId);
		const today = todayBeijing();
		const wStart = windowStartDay(today);
		const rows = (await withRetry((sql) => sql`
			WITH t AS (SELECT * FROM tasks WHERE user_id = ${pgUser}),
			     d AS (SELECT task_id, day FROM task_completions WHERE user_id = ${pgUser} AND day > ${wStart})
			SELECT t.*, d.day FROM t LEFT JOIN d ON d.task_id = t.id ORDER BY t.id, d.day DESC
		`)) as Row[];

		// 按 task id 分组，把 day 聚成 days 数组
		const taskMap = new Map<string, { row: Row; days: string[] }>();
		for (const r of rows) {
			const id = r.id as string;
			if (!taskMap.has(id)) {
				taskMap.set(id, { row: r, days: [] });
			}
			// LEFT JOIN 无历史时 day 为 null，过滤掉
			if (r.day !== null && r.day !== undefined) {
				taskMap.get(id)!.days.push(r.day as string);
			}
		}

		const tasks: Task[] = [];
		for (const { row, days } of taskMap.values()) {
			tasks.push(toTask(row, { days, today }));
		}
		return tasks;
	}

	async createTask(userId: string, task: Task): Promise<Task> {
		// 五期契约（评审修复轮 M3）：每日任务的 tasks.completed 列恒 false、永不写入（真相只在 task_completions），
		// 与 updateTask 的防御性纵深（忽略 fields.completed）、createTasks 的硬编码 false、JsonRepo.updateTask 同款防线。
		await withRetry((sql) => sql`
			INSERT INTO tasks (id, user_id, title, description, completed, priority, due_date, tag_ids, recurrence, created_at, updated_at)
			VALUES (
				${task.id}, ${this.pgUserId(userId)}, ${task.title}, ${task.description ?? null},
				${task.recurrence === 'daily' ? false : task.completed}, ${task.priority}, ${task.dueDate ?? null}, ${task.tagIds},
				${task.recurrence ?? 'once'}, ${task.createdAt}, ${task.updatedAt}
			)`);
		return task;
	}

	async createTasks(userId: string, inputs: Task[]): Promise<Task[]> {
		if (inputs.length === 0) return [];
		const pgUser = this.pgUserId(userId);
		// 单语句多行 INSERT（一次往返）：不用 sql.unsafe()（该路径实测静默不落库），全部参数化。
		// 用 unnest 展开平行数组；嵌套数组（uuid[][]）驱动会序列化成一维，
		// 故把每行 tagIds 在 JS 侧拼成 '{id1,id2}' 数组字面量再 ::uuid[] 转型。
		// recurrence 是标量 text[]，无此陷阱。
		const ids = inputs.map((t) => t.id);
		const titles = inputs.map((t) => t.title);
		const descriptions = inputs.map((t) => t.description ?? null);
		const priorities = inputs.map((t) => t.priority);
		const dueDates = inputs.map((t) => t.dueDate ?? null);
		const tagLiterals = inputs.map((t) => `{${t.tagIds.join(',')}}`);
		const recurrences = inputs.map((t) => t.recurrence ?? 'once');
		const createdAt = new Date().toISOString();
		const stamps = inputs.map(() => createdAt);
		await withRetry((sql) => sql`
			INSERT INTO tasks (id, user_id, title, description, completed, priority, due_date, tag_ids, recurrence, created_at, updated_at)
			SELECT u.id, ${pgUser}, u.title, u.description, false, u.priority, u.due_date, u.tag_ids::uuid[], u.recurrence, u.created_at, u.created_at
			FROM unnest(
				${ids}::uuid[], ${titles}::text[], ${descriptions}::text[], ${priorities}::text[],
				${dueDates}::text[], ${tagLiterals}::text[], ${recurrences}::text[], ${stamps}::timestamptz[]
			) AS u(id, title, description, priority, due_date, tag_ids, recurrence, created_at)`);
		return inputs;
	}

	/**
	 * 五期改动：
	 * - SET 列表不加 recurrence（决策 ⑤ 创建后不可编辑）
	 * - 防御性纵深：若目标是每日任务，忽略 fields.completed（倒灌陷阱第二道防线）
	 * - UPDATE...RETURNING 改为 CTE 同时取回 hist days，使 toTask 能正确派生每日字段
	 */
	async updateTask(userId: string, taskId: string, fields: TaskUpdateFields): Promise<Task | null> {
		// ⚠️ 该环境下 sql.unsafe()（HTTP 路径）会静默不落库，故全部走 tagged template（WebSocket 路径）：
		// 先取当前行，在 JS 侧按 PATCH 语义合并（键存在才更新，null 清除），再整体 UPDATE 并刷新 updated_at
		const pgUser = this.pgUserId(userId);
		const rows = (await withRetry((sql) => sql`SELECT * FROM tasks WHERE id = ${taskId} AND user_id = ${pgUser}`)) as Row[];
		if (rows.length === 0) return null;
		const row = rows[0];

		const title = fields.title !== undefined ? fields.title : (row.title as string);
		const description = 'description' in fields
			? fields.description ?? null
			: ((row.description as string | null) ?? null);
		// 五期防御性纵深：每日任务的 completed 列恒 false、真相只在 task_completions，
		// 忽略 fields.completed 避免派生值经 HTTP 回环倒灌写库（Critical 陷阱第二道防线）
		const targetIsDaily = (row.recurrence as string) === 'daily';
		const completed = targetIsDaily
			? (row.completed as boolean)
			: (fields.completed !== undefined ? fields.completed : (row.completed as boolean));
		const priority = fields.priority !== undefined ? fields.priority : (row.priority as string);
		const dueDate = 'dueDate' in fields ? fields.dueDate ?? null : ((row.due_date as string | null) ?? null);
		const tagIds = fields.tagIds !== undefined ? fields.tagIds : [...((row.tag_ids as string[] | null) ?? [])];
		const updatedAt = new Date().toISOString();

		// CTE：UPDATE + 同时取回完成历史（使 toTask 能正确派生每日字段）
		const today = todayBeijing();
		const wStart = windowStartDay(today);
		const updated = (await withRetry((sql) => sql`
			WITH upd AS (
				UPDATE tasks
				SET title = ${title}, description = ${description}, completed = ${completed},
					priority = ${priority}, due_date = ${dueDate}, tag_ids = ${tagIds}, updated_at = ${updatedAt}
				WHERE id = ${taskId} AND user_id = ${pgUser}
				RETURNING *
			), hist AS (
				SELECT COALESCE(array_agg(day ORDER BY day DESC), '{}'::text[]) AS days
				FROM task_completions WHERE task_id = ${taskId} AND user_id = ${pgUser} AND day > ${wStart}
			)
			SELECT u.*, h.days FROM upd u CROSS JOIN hist h`)) as Row[];
		if (updated.length === 0) return null;
		const resultRow = updated[0];
		const days = (resultRow.days as string[] | null) ?? [];
		return toTask(resultRow, { days, today });
	}

	async deleteTask(userId: string, taskId: string): Promise<boolean> {
		const rows = (await withRetry((sql) => sql`DELETE FROM tasks WHERE id = ${taskId} AND user_id = ${this.pgUserId(userId)} RETURNING id`)) as Row[];
		return rows.length > 0;
	}

	/**
	 * 五期：每日任务打卡——单语句 CTE，1 次 Neon 往返完成「校验存在 → 增/删今天 → 回传派生结果」。
	 * done=true 走 INSERT ON CONFLICT DO NOTHING（强制：db.ts isRetryable 排除 23xxx，唯一键冲突不会被重试消化）。
	 * done=false 走对偶 DELETE ... USING tgt。
	 * 明确不用 sql.transaction()（决策 3）。
	 *
	 * RETURNING 非空即成功（guard_count > 0）；为空则区分 not_found / not_daily。
	 * 所有 count(*) 加 ::int（HTTP 驱动 bigint 回字符串，惯例见 chat-repo.ts:222、kb-repo.ts:219）。
	 */
	async setDailyCompletion(userId: string, taskId: string, done: boolean): Promise<DailyCompletionResult> {
		const pgUser = this.pgUserId(userId);
		const today = todayBeijing();
		const wStart = windowStartDay(today);

		let rows: Row[];
		if (done) {
			// INSERT 路径：guard 确保目标存在且为 daily
			rows = (await withRetry((sql) => sql`
				WITH tgt AS (SELECT * FROM tasks WHERE id = ${taskId} AND user_id = ${pgUser}),
				     guard AS (SELECT 1 AS ok FROM tgt WHERE (SELECT count(*)::int FROM tgt) = 1 AND (SELECT recurrence FROM tgt) = 'daily'),
				     ins AS (
				       INSERT INTO task_completions (task_id, user_id, day)
				       SELECT ${taskId}, ${pgUser}, ${today} FROM guard
				       ON CONFLICT (task_id, day) DO NOTHING
				       RETURNING 1 AS inserted
				     ),
				     hist AS (
				       SELECT COALESCE(array_agg(day ORDER BY day DESC), '{}'::text[]) AS days
				       FROM task_completions WHERE task_id = ${taskId} AND user_id = ${pgUser} AND day > ${wStart}
				     )
				SELECT t.*, h.days, (SELECT count(*)::int FROM ins) AS ins_count, (SELECT count(*)::int FROM guard) AS guard_count
				FROM tgt t CROSS JOIN hist h
			`)) as Row[];
		} else {
			// DELETE 路径：guard 确保目标存在且为 daily
			rows = (await withRetry((sql) => sql`
				WITH tgt AS (SELECT * FROM tasks WHERE id = ${taskId} AND user_id = ${pgUser}),
				     guard AS (SELECT 1 AS ok FROM tgt WHERE (SELECT count(*)::int FROM tgt) = 1 AND (SELECT recurrence FROM tgt) = 'daily'),
				     del AS (
				       DELETE FROM task_completions
				       WHERE task_id = ${taskId} AND user_id = ${pgUser} AND day = ${today}
				         AND (SELECT count(*)::int FROM guard) = 1
				       RETURNING 1 AS deleted
				     ),
				     hist AS (
				       SELECT COALESCE(array_agg(day ORDER BY day DESC), '{}'::text[]) AS days
				       FROM task_completions WHERE task_id = ${taskId} AND user_id = ${pgUser} AND day > ${wStart}
				     )
				SELECT t.*, h.days, (SELECT count(*)::int FROM del) AS del_count, (SELECT count(*)::int FROM guard) AS guard_count
				FROM tgt t CROSS JOIN hist h
			`)) as Row[];
		}

		// 0 行 → 任务不存在
		if (rows.length === 0) return { status: 'not_found' };

		const row = rows[0];
		const guardCount = Number(row.guard_count ?? 0);
		// guard_count = 0 → 任务存在但不是每日任务
		if (guardCount === 0) return { status: 'not_daily' };

		// 成功：hist 是 pre-statement 快照，JS 侧调整得到 post-operation days
		const histDays = (row.days as string[] | null) ?? [];
		const adjustedDays = done
			? [...histDays, today] // 幂等：computeStreak 内部 Set 去重
			: histDays.filter((d) => d !== today);
		const task = toTask(row, { days: adjustedDays, today });
		return { status: 'ok', task };
	}

	/**
	 * 五期：近 N 日有完成记录的去重任务数（供 care doneWeek 使用）。
	 * UNION 查询：每日任务查 task_completions 真实记录 + 一次性任务保留近似支路。
	 * count(*)::int 惯例（HTTP 驱动 bigint 回字符串）。
	 */
	async countRecentCompletions(userId: string, sinceDay: string): Promise<number> {
		const pgUser = this.pgUserId(userId);
		const rows = (await withRetry((sql) => sql`
			SELECT count(DISTINCT x.task_id)::int AS n FROM (
				SELECT tc.task_id FROM task_completions tc
					JOIN tasks t ON t.id = tc.task_id
				 WHERE tc.user_id = ${pgUser} AND t.recurrence = 'daily' AND tc.day >= ${sinceDay}
				UNION
				SELECT t.id FROM tasks t
				 WHERE t.user_id = ${pgUser} AND t.recurrence <> 'daily' AND t.completed
				   AND t.updated_at >= now() - interval '7 days'
			) x
		`)) as Row[];
		return rows.length > 0 ? Number(rows[0].n ?? 0) : 0;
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

/** JsonRepo 本地存储的每日任务附加字段（db.json 内可选，复用 daily.ts 纯函数派生） */
type JsonStoredTask = Task & { doneDates?: string[] };

/** 包装现有 store.ts 的内存 db + saveDb 落盘，userId 参数忽略（恒 'local'），行为与旧版完全一致 */
export class JsonRepo implements TodoRepo {
	/** 阶段 2 用户方法的内存占位（本阶段不会走 JsonRepo 鉴权） */
	private users: StoredUser[] = [];

	/** 个人信息 / 自带密钥的内存存储（不落盘，仅本地逃生门使用） */
	private profiles = new Map<string, JsonProfile>();

	/** 五期：listTasks 输出时对每日任务派生 completed/doneToday/streak（复用 daily.ts 纯函数，严禁另写 streak 算法） */
	async listTasks(_userId: string): Promise<Task[]> {
		const today = todayBeijing();
		return db.tasks.map((t) => {
			const stored = t as JsonStoredTask;
			const recurrence = stored.recurrence ?? 'once';
			// 分离内部存储字段 doneDates，不泄漏到 API 响应
			const { doneDates: _dd, ...rest } = stored;
			if (recurrence !== 'daily') {
				return { ...rest, recurrence } as Task;
			}
			// M4：派生前套用 STREAK_WINDOW_DAYS 窗口裁剪（today 恒在窗口内，doneToday 语义不变）
			const days = windowedDoneDays(_dd ?? [], today);
			const doneToday = days.includes(today);
			return {
				...rest,
				recurrence,
				completed: doneToday,
				doneToday,
				streak: computeStreak(days, today),
			} as Task;
		});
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

	/**
	 * 五期防御性纵深：每日任务忽略 fields.completed（倒灌陷阱第二道防线，与 PostgresRepo 一致）。
	 * 其余字段正常更新。
	 */
	async updateTask(_userId: string, taskId: string, fields: TaskUpdateFields): Promise<Task | null> {
		const task = db.tasks.find((t) => t.id === taskId) as JsonStoredTask | undefined;
		if (!task) return null;

		if (fields.title !== undefined) task.title = fields.title;
		if ('description' in fields) {
			if (fields.description == null) delete task.description;
			else task.description = fields.description;
		}
		// 五期防御性纵深：每日任务的 completed 列恒 false，忽略 fields.completed
		if (!isDaily(task)) {
			if (fields.completed !== undefined) task.completed = fields.completed;
		}
		if (fields.priority !== undefined) task.priority = fields.priority;
		if ('dueDate' in fields) {
			if (fields.dueDate == null) delete task.dueDate;
			else task.dueDate = fields.dueDate;
		}
		if (fields.tagIds !== undefined) task.tagIds = [...fields.tagIds];
		task.updatedAt = new Date().toISOString();

		await saveDb();

		// 返回带派生字段的 Task（每日任务需要 doneToday/streak）
		const today = todayBeijing();
		const recurrence = task.recurrence ?? 'once';
		const { doneDates: _dd, ...rest } = task;
		if (recurrence !== 'daily') {
			return { ...rest, recurrence } as Task;
		}
		// M4：同 listTasks——派生前套用 STREAK_WINDOW_DAYS 窗口裁剪
		const days = windowedDoneDays(_dd ?? [], today);
		const doneToday = days.includes(today);
		return {
			...rest,
			recurrence,
			completed: doneToday,
			doneToday,
			streak: computeStreak(days, today),
		} as Task;
	}

	async deleteTask(_userId: string, taskId: string): Promise<boolean> {
		const index = db.tasks.findIndex((t) => t.id === taskId);
		if (index === -1) return false;
		db.tasks.splice(index, 1);
		await saveDb();
		return true;
	}

	/**
	 * 五期：JsonRepo 的每日打卡实现——在 doneDates 数组上增/删今天，
	 * 复用 daily.ts 的 isDaily/computeStreak 派生结果，严禁另写 streak 算法。
	 */
	async setDailyCompletion(_userId: string, taskId: string, done: boolean): Promise<DailyCompletionResult> {
		const task = db.tasks.find((t) => t.id === taskId) as JsonStoredTask | undefined;
		if (!task) return { status: 'not_found' };
		if (!isDaily(task)) return { status: 'not_daily' };

		const today = todayBeijing();
		if (!task.doneDates) task.doneDates = [];
		if (done) {
			if (!task.doneDates.includes(today)) task.doneDates.push(today);
		} else {
			task.doneDates = task.doneDates.filter((d) => d !== today);
		}
		await saveDb();

		// M4：doneDates 存储完整保留，仅参与 streak 派生的日期套用 STREAK_WINDOW_DAYS 窗口裁剪
		const days = windowedDoneDays(task.doneDates, today);
		const doneToday = days.includes(today);
		const { doneDates: _dd, ...rest } = task;
		const result: Task = {
			...rest,
			recurrence: task.recurrence ?? 'once',
			completed: doneToday,
			doneToday,
			streak: computeStreak(days, today),
		} as Task;
		return { status: 'ok', task: result };
	}

	/**
	 * 五期：JsonRepo 的 countRecentCompletions——每日任务查 doneDates 真实记录 + 一次性任务保留近似支路。
	 */
	async countRecentCompletions(_userId: string, sinceDay: string): Promise<number> {
		const weekAgoMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
		const ids = new Set<string>();
		for (const t of db.tasks) {
			const stored = t as JsonStoredTask;
			if (isDaily(stored)) {
				// 每日任务：doneDates 中有 >= sinceDay 的记录即计入
				const dates = stored.doneDates ?? [];
				if (dates.some((d) => d >= sinceDay)) ids.add(stored.id);
			} else {
				// 一次性任务：completed=true 且 updatedAt 在近 7 日内
				if (stored.completed && new Date(stored.updatedAt).getTime() >= weekAgoMs) {
					ids.add(stored.id);
				}
			}
		}
		return ids.size;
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
