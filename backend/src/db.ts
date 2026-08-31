import { neon, type NeonQueryFunction } from '@neondatabase/serverless';

/**
 * 阶段 1 占位用户：tags/tasks 的 user_id 外键指向 users 表，
 * 本阶段 userId 恒为 'local'，映射到该固定哨兵 UUID（init-schema 已幂等插入）。
 */
export const LOCAL_USER_ID = '00000000-0000-0000-0000-000000000001';

/** 连接串优先级：非池化 → 非池化别名 → 池化兜底 */
export function getDatabaseUrl(): string | undefined {
	return (
		process.env.POSTGRES_URL_NON_POOLING ??
		process.env.DATABASE_URL_UNPOOLED ??
		process.env.DATABASE_URL
	);
}

/**
 * 惰性单例：首次调用才构造，模块加载不产生连接副作用。
 * v1.x 驱动默认不启用 fetch 连接缓存；失败路径由 withRetry 重建单例兜底。
 */
let sqlSingleton: NeonQueryFunction<boolean, boolean> | undefined;

export function getSql(): NeonQueryFunction<boolean, boolean> {
	if (!sqlSingleton) {
		const url = getDatabaseUrl();
		if (!url) {
			throw new Error('no DATABASE_URL configured');
		}
		sqlSingleton = neon(url);
	}
	return sqlSingleton;
}

/**
 * 该 Neon 环境偶发瞬时异常（同一合法参数间歇性报 22P02/42P01），
 * 统一查询重试包装：失败即重建客户端重试，最多 3 次。
 */
export async function withRetry<T>(fn: (sql: NeonQueryFunction<boolean, boolean>) => Promise<T>): Promise<T> {
	let lastErr: unknown;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			return await fn(getSql());
		} catch (err) {
			lastErr = err;
			// 重建客户端，避免沿用异常链路上的缓存状态
			sqlSingleton = undefined;
		}
	}
	throw lastErr;
}
