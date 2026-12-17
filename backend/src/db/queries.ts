/**
 * PoC Drizzle 查询辅助 — 演示 tags 表的 CRUD 操作如何用 Drizzle 替代手写 SQL。
 *
 * 迁移策略说明：
 * 现有 routes 全部通过 TodoRepo 接口抽象（PostgresRepo / JsonRepo 双模式），
 * PostgresRepo 内部的手写 SQL 与 withRetry 重试机制耦合较深（CTE、toTask 映射等）。
 * 本文件作为渐进式迁移的 PoC：
 * - 不修改现有 repo.ts / routes（新旧共存）
 * - 提供等价的 Drizzle 实现，供未来逐步替换 PostgresRepo 内的标签方法
 * - JsonRepo 模式（本地开发/测试）下这些函数不应被调用
 *
 * 使用方式（未来路由迁移时）：
 *   import { listTags, createTag, updateTag, deleteTag } from '../db/queries.js';
 */
import { eq, and, asc } from 'drizzle-orm';
import { getDb, schema } from './drizzle.js';

const { tags, tasks } = schema;

/* --- Tags CRUD (PoC) ------------------------------------------------------ */

/**
 * 列出用户所有标签（按创建时间升序）。
 * 等价于 PostgresRepo.listTags 中的：
 *   SELECT * FROM tags WHERE user_id = $1 ORDER BY created_at
 */
export async function listTags(userId: string) {
	const db = getDb();
	return db.select().from(tags).where(eq(tags.userId, userId)).orderBy(asc(tags.createdAt));
}

/**
 * 创建标签。
 * 等价于 PostgresRepo.createTag 中的 INSERT INTO tags ...
 * 唯一约束冲突时 Drizzle 会抛出 code=23505 的错误，调用方需 catch 处理。
 */
export async function createTag(params: {
	id: string;
	userId: string;
	name: string;
	color?: string | null;
	createdAt: string;
}) {
	const db = getDb();
	const [inserted] = await db
		.insert(tags)
		.values({
			id: params.id,
			userId: params.userId,
			name: params.name,
			color: params.color ?? null,
			createdAt: new Date(params.createdAt),
		})
		.returning();
	return inserted;
}

/**
 * 更新标签（PATCH 语义：仅更新传入的字段）。
 * 等价于 PostgresRepo.updateTag 中的 SELECT + UPDATE ... RETURNING *
 */
export async function updateTag(
	userId: string,
	tagId: string,
	fields: { name?: string; color?: string | null },
) {
	const db = getDb();
	const setValues: Record<string, unknown> = {};
	if (fields.name !== undefined) setValues.name = fields.name;
	if ('color' in fields) setValues.color = fields.color ?? null;

	if (Object.keys(setValues).length === 0) {
		// 无更新字段，返回当前行
		const [current] = await db
			.select()
			.from(tags)
			.where(and(eq(tags.id, tagId), eq(tags.userId, userId)));
		return current ?? null;
	}

	const [updated] = await db
		.update(tags)
		.set(setValues)
		.where(and(eq(tags.id, tagId), eq(tags.userId, userId)))
		.returning();
	return updated ?? null;
}

/**
 * 删除标签并同步从该用户所有任务的 tag_ids 中剔除。
 * 等价于 PostgresRepo.deleteTag 中的 DELETE + UPDATE tasks SET tag_ids = array_remove(...)
 *
 * 注意：array_remove 在 Drizzle 中需要用 sql 模板，这里演示 raw SQL 片段混用。
 */
export async function deleteTag(userId: string, tagId: string): Promise<boolean> {
	const db = getDb();
	const deleted = await db
		.delete(tags)
		.where(and(eq(tags.id, tagId), eq(tags.userId, userId)))
		.returning({ id: tags.id });

	if (deleted.length === 0) return false;

	// 从所有任务的 tag_ids 数组中移除该标签 ID
	// Drizzle 不直接支持 array_remove，使用 sql 模板
	const { sql } = await import('drizzle-orm');
	await db
		.update(tasks)
		.set({ tagIds: sql`array_remove(${tasks.tagIds}, ${tagId})` })
		.where(eq(tasks.userId, userId));

	return true;
}
