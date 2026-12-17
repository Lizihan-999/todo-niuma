import { neon, type NeonQueryFunction } from '@neondatabase/serverless';
import { installNeonTcpBridge } from './db/neon-tcp-bridge.js';
import { env } from './env.js';

installNeonTcpBridge();

/**
 * 阶段 1 占位用户：tags/tasks 的 user_id 外键指向 users 表，
 * 本阶段 userId 恒为 'local'，映射到该固定哨兵 UUID（init-schema 已幂等插入）。
 */
export const LOCAL_USER_ID = '00000000-0000-0000-0000-000000000001';

/** 连接串优先级：非池化 → 非池化别名 → 池化兜底；REPO_MODE=json 时屏蔽真实云库连接 */
export function getDatabaseUrl(): string | undefined {
	// 任务 #79：改读 env.ts 校验后的静态快照；?? 优先级与空串透传语义与改造前逐字一致
	const url = env.POSTGRES_URL_NON_POOLING ?? env.DATABASE_URL_UNPOOLED ?? env.DATABASE_URL;
	if (!url) return undefined;
	if (env.REPO_MODE === 'json' && !(env.NODE_ENV === 'test' && /\.invalid\b/i.test(url))) {
		return undefined;
	}
	return url;
}

/**
 * 惰性单例：首次调用才构造，模块加载不产生连接副作用。
 * v1.x 驱动默认不启用 fetch 连接缓存；失败路径由 withRetry 重建单例兜底。
 */
let sqlSingleton: NeonQueryFunction<boolean, boolean> | undefined;
let sqlSingletonUrl: string | undefined;

export function getSql(): NeonQueryFunction<boolean, boolean> {
	const url = getDatabaseUrl();
	if (!url) {
		throw new Error('no DATABASE_URL configured');
	}
	if (!sqlSingleton || sqlSingletonUrl !== url) {
		sqlSingleton = neon(url);
		sqlSingletonUrl = url;
	}
	return sqlSingleton;
}

/**
 * 是否值得重试（C5）：仅排除 23xxx 完整性约束违反（唯一键 23505 / 外键 23503 / 检查约束 23514 …）——
 * 这类错误重试必然再犯，立即抛出省两次往返。其余一律可重试：
 * - Neon 该环境偶发瞬时误报 22P02（invalid_text_representation）/ 42P01（undefined_table），同参重连即恢复；
 * - 连接类 08*（connection_exception）/ 57P0*（operator intervention / crash shutdown）/ 40001（serialization_failure）；
 * - 网络层 ETIMEDOUT / ECONNRESET（无 SQLSTATE，取 err.code 字符串）；
 * - 无法识别的错误（含 code 缺失 / 非对象）默认可重试。
 */
export function isRetryable(err: unknown): boolean {
	if (typeof err !== 'object' || err === null) return true;
	const raw = (err as { code?: unknown }).code;
	const code = typeof raw === 'string' ? raw : '';
	if (code.startsWith('23')) return false;
	return true;
}

/**
 * 该 Neon 环境偶发瞬时异常（同一合法参数间歇性报 22P02/42P01），
 * 统一查询重试包装：失败即重建客户端重试，最多 3 次；
 * C5：完整性约束类（23xxx，isRetryable=false）立即抛出，不浪费重试预算。
 */
export async function withRetry<T>(
	fn: (sql: NeonQueryFunction<boolean, boolean>) => Promise<T>,
): Promise<T> {
	let lastErr: unknown;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			return await fn(getSql());
		} catch (err) {
			lastErr = err;
			// C5：不可重试（23xxx 完整性约束）立即抛出
			if (!isRetryable(err)) throw err;
			// 重建客户端，避免沿用异常链路上的缓存状态
			sqlSingleton = undefined;
			sqlSingletonUrl = undefined;
		}
	}
	throw lastErr;
}
