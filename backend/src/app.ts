import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import { requireAuth } from './auth.js';
import healthRouter from './routes/health.js';
import { createAiRouter } from './routes/ai.js';
import { createAuthRouter } from './routes/auth.js';
import { createTagsRouter } from './routes/tags.js';
import { createTasksRouter } from './routes/tasks.js';
import { JsonRepo, PostgresRepo, type TodoRepo } from './repo.js';

export interface ApiError extends Error {
	status?: number;
}

export function createApp(repo: TodoRepo): express.Express {
	const app = express();

	// cookie 解析前置：AI 路由挂载在全局 body 解析之前，同样依赖它
	app.use(cookieParser());

	// AI 路由：鉴权 + 4mb 解析（识图 base64 较大），必须先于全局 100kb 解析挂载，
	// 否则 body 会被全局解析器按 100kb 截断（413）
	app.use('/api/ai', requireAuth, express.json({ limit: '4mb' }), createAiRouter(repo));

	app.use(express.json({ limit: '100kb' }));

	// 公开路由：健康检查与登录鉴权本身不需要凭证
	app.use('/api/health', healthRouter);
	app.use('/api/auth', createAuthRouter(repo));

	// 业务路由：一律前置鉴权，未登录统一 401
	app.use('/api/tasks', requireAuth, createTasksRouter(repo));
	app.use('/api/tags', requireAuth, createTagsRouter(repo));

	// /api 下未匹配的路由统一 404
	app.use('/api', (_req: Request, res: Response) => {
		res.status(404).json({ error: 'Not found' });
	});

	// 统一错误中间件：所有异常都收敛为 { error: string }
	app.use((err: ApiError, _req: Request, res: Response, _next: NextFunction) => {
		const status = typeof err.status === 'number' && err.status >= 400 ? err.status : 500;
		const message = err.message || 'Internal server error';
		if (status >= 500) {
			console.error('[app] unhandled error:', err);
		}
		res.status(status).json({ error: message });
	});

	return app;
}

/**
 * Vercel 函数入口（backend/src/app.ts 为 vercel.json 指定入口）：
 * 生产必连云库；本地无 DATABASE_URL 时用 JsonRepo 兜底。
 * 仓储惰性构造，且 PostgresRepo 构造本身不建立连接，模块加载无崩溃副作用。
 */
function createDefaultRepo(): TodoRepo {
	return process.env.DATABASE_URL ? new PostgresRepo() : new JsonRepo();
}

export default createApp(createDefaultRepo());
