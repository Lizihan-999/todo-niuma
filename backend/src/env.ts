/**
 * 环境变量启动校验（任务 #79）：纯 Zod 实现，零框架依赖。
 *
 * 设计原则——**不改变任何现有运行时行为**，只把"已经隐含的假设"变成"显式启动校验"：
 *
 * 1. 惰性语义保留：AI 模型档位/白名单（ai/client.ts、ai/asr.ts、ai/rerank.ts）、
 *    功能开关（flags.ts flagOff）、TODO_DB_PATH（store.ts resolveDbPath，测试隔离
 *    依赖"env 在 import 之后、首次读写之前设置也生效"）仍按原样在请求期/读写期
 *    惰性读 process.env，本模块只对它们做**启动期格式体检**（值非法立即报错退出），
 *    不接管读取。
 * 2. 三态语义保留：REPO_MODE / NODE_ENV 的「未设置」与「设置为某值」在仓储选择
 *    （app.ts createDefaultRepo / server.ts selectRepo）中语义不同，故 schema 一律
 *    .optional()、**不设 default**——'未设置' 必须保持 undefined，绝不能被默认值
 *    改写成 'json'（否则会绕过 getDatabaseUrl 分支、改变生产行为）。
 * 3. 空串逐字保真：local-test.env 用 `DATABASE_URL=`（空值）做防御纵深，Node
 *    `--env-file` 加载后 process.env.DATABASE_URL === ''，而 `'' ?? x` 返回 ''——
 *    连接串三兄弟按原样透传空串（不做 min(1) 归一），保证 getDatabaseUrl 的
 *    ?? 链行为与改造前逐字节一致。
 * 4. 生产降级路径保留：REPO_MODE=postgres 且无连接串时，app.ts 的拒服仓储(503)
 *    分支必须照常工作（Vercel 上进程不能崩），故交叉校验只 console.error 告警、
 *    **不 throw**；抛错退出仅用于「格式非法」与「生产缺 JWT_SECRET」。
 *
 * 未纳入本 schema 的变量（有意为之）：
 * - TODO_DB_PATH：测试隔离预加载（tests/_isolate-db.ts）在运行时改写，必须保持惰性直读；
 * - MIGRATE_DRY_RUN / MIGRATE_ALLOW_PROD：仅 scripts/init-schema.ts（独立入口，自带 .env 解析）使用；
 * - VERCEL_OIDC_TOKEN / PG* / POSTGRES_PRISMA_URL 等：Vercel/Neon 平台自动注入，代码不读取。
 */
import { z } from 'zod';

/** 空串归一为 undefined：用于「空串 === 未配置」语义的变量（与消费处 !x / === 'x' 判断逐字等价） */
const emptyToUndef = (v: unknown) => (v === '' ? undefined : v);

/** 模型名单项：宽松字符集体检（字母数字 . : _ -），只拦明显手误，不拦合法自定义模型名 */
const modelName = z.string().regex(/^[A-Za-z0-9._:-]+$/, '模型名只允许字母数字与 . : _ - 字符');

/** 模型白名单：逗号分隔的模型名列表（消费处 envList 惰性解析，这里只做格式体检） */
const modelList = z
	.string()
	.regex(/^[A-Za-z0-9._:-]+(?:\s*,\s*[A-Za-z0-9._:-]+)*$/, '模型白名单必须是非空的逗号分隔列表');

/** 功能开关（flags.ts flagOff 消费）：仅识别 'off'，其它值一律视为开启 → 合法值只有 'off' */
const offSwitch = z.literal('off');
/** 二态开关（计划/图/细粒度开关）：仅识别 'on' 或 'off'（允许空串归一为 undefined） */
const onOffSwitch = z.preprocess(emptyToUndef, z.enum(['on', 'off']).optional());
/** 非负整数配置项（允许空串归一为 undefined） */
const nonNegInt = z.preprocess(emptyToUndef, z.coerce.number().int().min(0).optional());

/**
 * Postgres 连接串：允许空串（见文件头原则 3，local-test.env 用空值做防御纵深，
 * getDatabaseUrl 的 ?? 链必须逐字看到 ''）；非空时强制 postgres(ql):// 协议前缀。
 * 注：不用 z.url({ pattern })——实测 zod@4.6.5 的 pattern 选项对协议不生效（mysql://x 会通过），
 * 故改用 z.string().regex 显式锚定协议，才能真正拦住"连接串协议写错"这类历史 pitfall。
 */
const pgUrl = z.union([
	z.literal(''),
	z.string().regex(/^(postgres|postgresql):\/\/\S+/, '必须是 postgres(ql):// 连接串（或留空）'),
]);

/** http(s) URL：同样允许空串透传，非空时强制 http(s):// 前缀 */
const httpUrl = z.union([
	z.literal(''),
	z.string().regex(/^https?:\/\/\S+/, '必须是 http(s):// URL（或留空）'),
]);

const serverEnvSchema = z.object({
	// ── 运行时基础 ────────────────────────────────────────────────
	NODE_ENV: z.preprocess(emptyToUndef, z.enum(['development', 'test', 'production']).optional()),
	/** Vercel 运行时注入 VERCEL=1（app.ts isProductionRuntime 消费） */
	VERCEL: z.preprocess(emptyToUndef, z.string().optional()),
	/** server.ts 监听端口；非法值由下方交叉校验按既有文案 exit(1)（改造前 server.ts 手动校验的同款行为） */
	PORT: z.preprocess(emptyToUndef, z.coerce.number().int().min(1).max(65535).optional()),

	// ── 仓储选择（任务 #24/#56 历史 pitfall 的核心变量）─────────────
	/** 三态：undefined(未设置) | 'json'(本地逃生门) | 'postgres'；非法值启动即报错（根治拼写漂移静默连生产） */
	REPO_MODE: z.preprocess(emptyToUndef, z.enum(['json', 'postgres']).optional()),
	/** 连接串三兄弟：空串按原样透传（见文件头原则 3）；非空时必须是 postgres(ql):// URL */
	DATABASE_URL: pgUrl.optional(),
	DATABASE_URL_UNPOOLED: pgUrl.optional(),
	POSTGRES_URL_NON_POOLING: pgUrl.optional(),

	// ── 鉴权与密钥 ────────────────────────────────────────────────
	/** 本地/测试允许缺失（auth.ts getSecret 惰性抛错语义保留）；生产缺失或非空但 <16 字符 → 启动即报错 */
	JWT_SECRET: z.preprocess(
		emptyToUndef,
		z.string().min(16, 'JWT_SECRET 至少 16 字符').optional(),
	),
	/** 运维兜底共享百炼钥匙（routes/ai.ts resolveUserKey 惰性消费，AI 功能可选） */
	DASHSCOPE_API_KEY: z.preprocess(emptyToUndef, z.string().min(1).optional()),
	/** 用户自带钥匙的 AES-256-GCM 主密钥（ai/secrets.ts 惰性消费，缺失时 503 语义保留） */
	AI_KEY_ENCRYPTION_SECRET: z.preprocess(emptyToUndef, z.string().min(1).optional()),
	/** 微信小程序凭据（wx-auth / content-security 惰性消费，缺失时 503/放行语义保留） */
	WX_APPID: z.preprocess(emptyToUndef, z.string().min(1).optional()),
	WX_SECRET: z.preprocess(emptyToUndef, z.string().min(1).optional()),

	// ── AI 配置（消费处全部保持惰性读取，此处仅启动期格式体检）──────
	DASHSCOPE_BASE_URL: httpUrl.optional(),
	AI_TEXT_MODEL: modelName.optional(),
	AI_VISION_MODEL: modelName.optional(),
	AI_ASR_MODEL: modelName.optional(),
	AI_EMBED_MODEL: modelName.optional(),
	AI_RERANK_MODEL: modelName.optional(),
	AGENT_LOOP_MODEL: modelName.optional(),
	AI_ASR_LANGUAGE: z
		.string()
		.regex(/^[A-Za-z_-]+$/, 'AI_ASR_LANGUAGE 只允许字母/下划线/连字符')
		.optional(),
	AI_TEXT_MODELS: modelList.optional(),
	AI_VISION_MODELS: modelList.optional(),
	AI_ASR_MODELS: modelList.optional(),

	// ── 功能开关（flags.ts flagOff 惰性消费，'off' 之外的值启动即报错）──
	AGENT_STREAM: offSwitch.optional(),
	AI_AGENT: offSwitch.optional(),
	AI_ASR: offSwitch.optional(),
	AI_CARE: offSwitch.optional(),
	AI_HYBRID: offSwitch.optional(),
	AI_RAG: offSwitch.optional(),
	AI_RERANK: offSwitch.optional(),
	AI_IMAGE_PARSE: offSwitch.optional(),
	KB_UPLOAD: offSwitch.optional(),
	AI_SKILLS: offSwitch.optional(),
	AI_MCP: offSwitch.optional(),
	/** 计划与图开关（含三级细粒度开关：创建/执行/查询） */
	AI_GOAL_PLAN: onOffSwitch,
	AI_WEEK_PLAN: onOffSwitch,
	AI_CHAT_GRAPH: onOffSwitch,
	AI_PLAN_CREATE: onOffSwitch,
	AI_PLAN_EXECUTE: onOffSwitch,
	AI_PLAN_QUERY: onOffSwitch,
	/** 共享钥匙兜底开关：仅识别 'on'（routes/ai.ts resolveUserKey 消费） */
	AI_SHARED_KEY_FALLBACK: z.literal('on').optional(),
	/** 内容审核降级策略：open=故障跳过（默认），closed=故障拦截 503 */
	CONTENT_SECURITY_FAIL_MODE: z.preprocess(emptyToUndef, z.enum(['open', 'closed']).optional()),

	// ── RAG / 自适应上下文 / MCP 治理开关（消费处惰性读取）──────────
	AI_RAG_MODE: z.preprocess(
		emptyToUndef,
		z.enum(['offline_local', 'live_dashscope', 'offline', 'live']).optional(),
	),
	AI_LIVE_EMBED: onOffSwitch,
	AI_RAG_ROUTER: onOffSwitch,
	AI_ADAPTIVE_CONTEXT: onOffSwitch,
	AI_TRAJECTORY_FEEDBACK: onOffSwitch,
	MCP_READ_ONLY: onOffSwitch,
	AI_CONTEXT_BUDGET_TOKENS: nonNegInt,

	// ── 费用限额、可观测性与外部只读 MCP ─────────────────────────
	AI_DAILY_CHAT_LIMIT: nonNegInt,
	AI_DAILY_PLAN_LIMIT: nonNegInt,
	AI_MAX_TOOL_CALLS_PER_TURN: nonNegInt,
	AI_USER_DAILY_BUDGET_FEN: nonNegInt,
	AI_PLATFORM_DAILY_BUDGET_FEN: nonNegInt,
	AI_PLATFORM_MONTHLY_BUDGET_FEN: nonNegInt,
	METRICS_BEARER_TOKEN: z.preprocess(emptyToUndef, z.string().min(1).optional()),
	ALERT_WEBHOOK_URL: httpUrl.optional(),
	MCP_EXTERNAL_SERVERS: z.preprocess(emptyToUndef, z.string().optional()),
});

export type Env = z.infer<typeof serverEnvSchema>;

/**
 * 把 ZodError 摊平成人类可读的明细行。
 * 用 error.issues（扁平、字段路径 + 消息稳定）而非 treeifyError——
 * 实测 zod@4.6.5 的 treeifyError 返回 { errors, properties } 树、无 path/children 字段，
 * 直接遍历会漏掉所有明细（只剩表头），故弃用。
 */
function describeIssues(error: z.ZodError): string {
	return error.issues
		.map((issue) => {
			const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
			return `  - ${path}: ${issue.message}`;
		})
		.join('\n');
}

function loadEnv(): Env {
	const result = serverEnvSchema.safeParse(process.env);
	if (!result.success) {
		console.error('[env] 环境变量校验失败（拒绝带着非法配置启动）：');
		console.error(describeIssues(result.error));
		process.exit(1);
	}
	const parsed = result.data;

	// PORT 非法：沿用改造前 server.ts 的既有文案与 exit(1) 行为。
	// 注：schema 的 int/min/max 会先拦截大部分非法值，此处兜底 NaN（如 PORT=abc 经 coerce 得 NaN）。
	const rawPort = process.env.PORT ?? '3301';
	if (
		parsed.PORT !== undefined &&
		(!Number.isInteger(parsed.PORT) || parsed.PORT < 1 || parsed.PORT > 65535)
	) {
		console.error(`[backend] 非法的 PORT 环境变量："${rawPort}"，必须是 1-65535 之间的整数`);
		process.exit(1);
	}

	// 生产缺 JWT_SECRET → 启动即报错退出（任务 #79 显式化；本地/测试保留 auth.ts 惰性抛错语义）
	const isProduction = parsed.NODE_ENV === 'production' || parsed.VERCEL === '1';
	if (isProduction && !parsed.JWT_SECRET) {
		console.error(
			'[env] 生产环境（NODE_ENV=production 或 VERCEL=1）必须设置 JWT_SECRET（≥16 字符），拒绝启动',
		);
		process.exit(1);
	}

	// 交叉体检：REPO_MODE=postgres 但三个连接串候选全空。
	// 只告警不退出：app.ts createDefaultRepo 对该组合的既有行为是拒服仓储(503)、进程照常存活，
	// 启动抛错会把 Vercel 函数打崩、改变生产降级路径（见文件头原则 4）。
	if (
		parsed.REPO_MODE === 'postgres' &&
		!parsed.POSTGRES_URL_NON_POOLING &&
		!parsed.DATABASE_URL_UNPOOLED &&
		!parsed.DATABASE_URL
	) {
		console.error(
			'[env] ⚠️ REPO_MODE=postgres 但未找到任何云库连接串（DATABASE_URL/POSTGRES_URL_NON_POOLING/DATABASE_URL_UNPOOLED），服务将以拒服仓储(503)运行',
		);
	}

	return parsed;
}

/** 进程级唯一实例：import 即校验，非法配置在模块加载期报错退出（快于任何路由/建连副作用） */
export const env: Env = loadEnv();
