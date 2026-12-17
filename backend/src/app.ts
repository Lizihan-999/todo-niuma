import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import { requireAuth } from './auth.js';
import { env } from './env.js';
import { createHealthRouter } from './routes/health.js';
import { createAiRouter } from './routes/ai.js';
import { createAuthRouter } from './routes/auth.js';
import { createChatRouter } from './routes/chat.js';
import { createPlanRouter } from './plans/routes.js';
import { createKbRouter } from './routes/kb.js';
import { createProfileRouter } from './routes/profile.js';
import { createTagsRouter } from './routes/tags.js';
import { createTasksRouter } from './routes/tasks.js';
import { createWxAuthRouter } from './routes/wx-auth.js';
import { createUploadRouter } from './routes/upload.js';
import { createPrivacyRouter } from './routes/privacy.js';
import { flagOff } from './flags.js';
import { handleMcpJsonRpc, type McpJsonRpcRequest } from './mcp/server.js';
import { httpMetricsMiddleware } from './observability.js';
import {
	assertContentAllowed,
	createContentSecurityMiddleware,
	type ContentSecurityDeps,
} from './middleware/content-security.js';
import { getDatabaseUrl, withRetry } from './db.js';
import { JsonRepo, PostgresRepo, type TodoRepo } from './repo.js';

export interface ApiError extends Error {
	status?: number;
	/** 机器可读错误码（如 AI_KEY_REQUIRED / AI_KEY_INVALID），随响应体下发 */
	code?: string;
}

export type RepoKind = 'postgres' | 'json' | 'none';

export function createApp(
	repo: TodoRepo,
	repoKind: RepoKind = 'json',
	securityDeps?: ContentSecurityDeps,
): express.Express {
	const app = express();
	const contentSecurityMiddleware = createContentSecurityMiddleware(securityDeps);

	// cookie 解析前置：AI 路由挂载在全局 body 解析之前，同样依赖它
	app.use(cookieParser());
	app.use(httpMetricsMiddleware());

	// AI 路由：鉴权 + 4mb 解析（识图 base64 较大），必须先于全局 100kb 解析挂载，
	// 否则 body 会被全局解析器按 100kb 截断（413）
	app.use('/api/ai', requireAuth, express.json({ limit: '4mb' }), createAiRouter(repo));

	// 个人信息路由：鉴权 + 512kb 解析（头像 dataUrl ≤200000 字符），同样先于全局 100kb 解析
	app.use(
		'/api/profile',
		requireAuth,
		express.json({ limit: '512kb' }),
		contentSecurityMiddleware,
		createProfileRouter(repo),
	);

	// 三期知识库路由：鉴权 + 1mb 解析（批量 20 条 × 2000 字），先于全局 100kb 解析
	app.use(
		'/api/kb',
		requireAuth,
		express.json({ limit: '1mb' }),
		contentSecurityMiddleware,
		createKbRouter(repo),
	);

	// 四期陪伴型 Agent 会话路由：鉴权 + 100kb 解析（仿 kb 挂载模式）
	app.use(
		'/api/chat/plans',
		requireAuth,
		express.json({ limit: '100kb' }),
		contentSecurityMiddleware,
		createPlanRouter(repo),
	);
	app.use(
		'/api/chat',
		requireAuth,
		express.json({ limit: '100kb' }),
		contentSecurityMiddleware,
		createChatRouter(repo),
	);

	app.use(express.json({ limit: '100kb' }));

	// 公开路由：隐私政策页面（微信小程序审核需要）、健康检查与登录鉴权
	app.use('/privacy', createPrivacyRouter());
	app.use('/api/health', createHealthRouter(repoKind));
	app.use('/api/auth', createAuthRouter(repo));
	app.use('/api/auth', createWxAuthRouter());

	// 业务路由：一律前置鉴权，未登录统一 401
	app.use('/api/tasks', requireAuth, contentSecurityMiddleware, createTasksRouter(repo));
	app.use('/api/tags', requireAuth, contentSecurityMiddleware, createTagsRouter(repo));

	// MCP JSON-RPC 2.0 服务端点（前置鉴权，可用 AI_MCP=off 关闭）
	app.post('/api/mcp', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
		if (flagOff('AI_MCP')) {
			res.status(503).json({ error: 'MCP 服务暂未开放（AI_MCP=off）' });
			return;
		}
		try {
			const userId = (req as unknown as { userId: string }).userId;
			const rpcReq = (req.body ?? {}) as McpJsonRpcRequest;
			const rpcRes = await handleMcpJsonRpc(rpcReq, { repo, userId, securityDeps });
			if (rpcRes === null) {
				res.status(204).end();
				return;
			}
			res.json(rpcRes);
		} catch (err) {
			next(err);
		}
	});

	// 文件上传路由：鉴权 + multer multipart（不走 JSON body 解析）
	app.use(
		'/api',
		requireAuth,
		createUploadRouter(repo, (req, texts) => assertContentAllowed(req, texts, securityDeps)),
	);

	// /api 下未匹配的路由统一 404
	app.use('/api', (_req: Request, res: Response) => {
		res.status(404).json({ error: 'Not found' });
	});

	// 统一错误中间件：所有异常都收敛为 { error, code? }（code 存在才下发）
	app.use((err: ApiError, _req: Request, res: Response, _next: NextFunction) => {
		if (err && (err as { name?: string }).name === 'MulterError') {
			const code = (err as { code?: string }).code;
			const status = code === 'LIMIT_FILE_SIZE' ? 413 : 400;
			res.status(status).json({
				error: err.message || '文件上传参数错误',
				...(code ? { code } : {}),
			});
			return;
		}
		const status = typeof err.status === 'number' && err.status >= 400 ? err.status : 500;
		const message = err.message || 'Internal server error';
		if (status >= 500) {
			console.error('[app] unhandled error:', err);
		}
		res.status(status).json({ error: message, ...(err.code ? { code: err.code } : {}) });
	});

	return app;
}

/**
 * 生产缺云库连接串时的拒服仓储：任何数据方法都抛 503 语义错误，
 * 避免静默回退到内存/文件存储造成跨实例数据丢失（任务 #24 根因）。
 */
function createRefuseRepo(): TodoRepo {
	return new Proxy({} as TodoRepo, {
		get(_target, prop) {
			// 兼容 await / 类型探测，其余属性一律返回抛错方法
			if (prop === 'then' || typeof prop === 'symbol') return undefined;
			return () => {
				const err: ApiError = new Error(
					'云库未配置，服务暂不可用（database not configured）',
				);
				err.status = 503;
				throw err;
			};
		},
	});
}

/** 是否运行在托管生产环境（Vercel 运行时注入 VERCEL=1 且 NODE_ENV=production） */
function isProductionRuntime(): boolean {
	return env.NODE_ENV === 'production' || env.VERCEL === '1';
}

/**
 * Vercel 函数入口（backend/src/app.ts 为 vercel.json 指定入口）。
 * 仓储选择规则（任务 #24 加固）：
 * 1. REPO_MODE=json 显式指定 → JsonRepo（本地/调试逃生门）；
 * 2. 任一云库连接串存在（与 getSql 同款优先级，避免变量名分叉）→ PostgresRepo；
 * 3. 无连接串且运行在生产 → 拒服仓储（503），绝不静默回退内存存储；
 * 4. 无连接串且非生产 → JsonRepo 本地兜底。
 */
function createDefaultRepo(): { repo: TodoRepo; kind: RepoKind } {
	if (env.REPO_MODE === 'json') {
		return { repo: new JsonRepo(), kind: 'json' };
	}
	if (getDatabaseUrl()) {
		return { repo: new PostgresRepo(), kind: 'postgres' };
	}
	if (env.REPO_MODE === 'postgres' || isProductionRuntime()) {
		console.error(
			'[app] 未找到云库连接串（DATABASE_URL/POSTGRES_URL_NON_POOLING/DATABASE_URL_UNPOOLED），生产环境拒绝回退本地存储',
		);
		return { repo: createRefuseRepo(), kind: 'none' };
	}
	return { repo: new JsonRepo(), kind: 'json' };
}

/**
 * C-1 启动自检（fire-and-forget）：只读查 information_schema.columns 判断 chat_messages.seq 是否存在。
 * 缺失时 console.error 明确告警（提示需先跑 migrate），但严禁抛错或阻断启动——
 * 否则会拖死三期既有端点（它们不依赖 seq 列）。
 */
function schemaSelfCheck(): void {
	// F-1 门禁修复：无云库 **或** 显式 REPO_MODE=json（本地/调试逃生门）都直接返回、绝不自检。
	// 根因：本函数在 app.ts 模块顶层被调用（server.ts import 即触发），原门禁只有 `!getDatabaseUrl()`、
	// 与 REPO_MODE 无关；而 Node `--env-file` 不会清空进程环境里已存在的同名变量，
	// 于是 shell 已导出 DATABASE_URL 时，即便 dev:local 走 JsonRepo，这里仍会对该连接串发一次真实只读查询。
	// 追加 REPO_MODE==='json' 短路后，本地/调试模式零连接尝试。
	// 生产安全：生产 REPO_MODE 非 json（NODE_ENV=production / VERCEL=1），门禁与修复前逐字等价、自检照常运行。
	if (!getDatabaseUrl() || env.REPO_MODE === 'json') return;
	withRetry(
		(sql) =>
			sql`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'chat_messages' AND column_name = 'seq'`,
	)
		.then((rows) => {
			if ((rows as unknown[]).length === 0) {
				console.error(
					'[app] ⚠️ schema 漂移告警：chat_messages.seq 列不存在！' +
						'请先执行 "pnpm --filter backend migrate" 完成迁移，再部署/重启服务。' +
						'（本告警不阻断启动，但消息排序功能将降级。）',
				);
			}
		})
		.catch((err) => {
			// 自检本身失败（网络/权限）：仅告警，绝不阻断
			console.error('[app] schema 自检查询失败（不阻断启动）:', err);
		});
}

const { repo, kind } = createDefaultRepo();

// 启动时异步自检 schema（fire-and-forget，不阻塞模块导出）
schemaSelfCheck();

export default createApp(repo, kind);
