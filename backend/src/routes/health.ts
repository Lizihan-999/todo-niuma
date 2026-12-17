import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { env } from '../env.js';
import { collectOperationalMetrics } from '../observability.js';

function tokensMatch(actual: string, expected: string): boolean {
	const a = Buffer.from(actual, 'utf8');
	const b = Buffer.from(expected, 'utf8');
	return a.length === b.length && timingSafeEqual(a, b);
}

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

	// 运维可观测性指标汇总（脱敏，不含任何用户隐私、正文或 API 密钥）
	router.get('/metrics', async (req, res, next) => {
		const token = process.env.METRICS_BEARER_TOKEN;
		if (!token && env.NODE_ENV === 'production') {
			res.status(503).json({ error: 'METRICS_BEARER_TOKEN not configured' });
			return;
		}
		if (token) {
			const header = req.get('Authorization') ?? '';
			const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
			if (!tokensMatch(bearer, token)) {
				res.status(401).json({ error: 'Unauthorized' });
				return;
			}
		}
		try {
			res.json(await collectOperationalMetrics());
		} catch (err) {
			next(err);
		}
	});

	return router;
}
