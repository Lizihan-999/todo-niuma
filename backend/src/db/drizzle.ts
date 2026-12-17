/**
 * Drizzle ORM 实例 — 惰性单例，与现有 db.ts 的 neon() 连接方式兼容。
 *
 * 设计原则：
 * - 仅在 REPO_MODE=postgres 且有 DATABASE_URL 时创建实例
 * - 复用 env.ts 校验后的环境变量（只读导入，不修改 env.ts）
 * - 复用 db.ts 的 getDatabaseUrl() 保持连接串优先级一致
 * - 不修改现有 db.ts（新旧共存）
 * - JsonRepo 模式下 getDb() 不应被调用；若误调则抛出明确错误
 */
import { drizzle, type NeonHttpDatabase } from 'drizzle-orm/neon-http';
import { neon } from '@neondatabase/serverless';
import { getDatabaseUrl } from '../db.js';
import * as schema from './schema.js';

export type Db = NeonHttpDatabase<typeof schema>;

let dbInstance: Db | null = null;

/**
 * 获取 Drizzle ORM 数据库实例（惰性单例）。
 * 首次调用时构造 neon HTTP client 并包装为 Drizzle 实例。
 *
 * @throws 当 DATABASE_URL 未配置时抛出明确错误
 */
export function getDb(): Db {
	if (!dbInstance) {
		const connectionString = getDatabaseUrl();
		if (!connectionString) {
			throw new Error(
				'[drizzle] DATABASE_URL 未配置，无法创建 Drizzle 实例。' +
					'请确保 REPO_MODE=postgres 且设置了有效的连接串。',
			);
		}
		const sql = neon(connectionString);
		dbInstance = drizzle(sql, { schema });
	}
	return dbInstance;
}

/** 重置单例（仅供测试使用） */
export function resetDb(): void {
	dbInstance = null;
}

export { schema };
