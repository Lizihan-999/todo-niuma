import { Router } from 'express';
import { env } from '../env.js';

/**
 * 健康检查。附加运维字段（任务 #24 引入，无害保留）：
 * - repo: 本实例实际使用的仓储（'postgres' | 'json' | 'none'）
 * - env: 各候选连接串变量是否存在（仅布尔，不泄露值）
 * 用于确认各函数实例恒用 Postgres 仓储。
 */
export function createHealthRouter(repoKind: 'postgres' | 'json' | 'none'): Router {
	const router = Router();

	router.get('/', (_req, res) => {
		res.json({
			status: 'ok',
			repo: repoKind,
			env: {
				DATABASE_URL: Boolean(env.DATABASE_URL),
				POSTGRES_URL_NON_POOLING: Boolean(env.POSTGRES_URL_NON_POOLING),
				DATABASE_URL_UNPOOLED: Boolean(env.DATABASE_URL_UNPOOLED),
			},
		});
	});

	return router;
}

export default createHealthRouter;
