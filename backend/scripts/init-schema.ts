import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { neon } from '@neondatabase/serverless';
import { closeNeonTcpPools, installNeonTcpBridge } from '../src/db/neon-tcp-bridge.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 脚本内自行读取 ../.env（最稳：不依赖 tsx/node 的 --env-file 参数行为）
// 已存在的环境变量优先，不被 .env 覆盖
//
// ⚠️ M1（安全）：RUNTIME_ONLY_KEYS 是「运行时专属」开关，只能来自真实进程环境
// （命令行 / CI 注入），永不从 .env 回灌。否则开发者把 MIGRATE_ALLOW_PROD=1 写进本地
// .env（本项目 .env 指向全环境共用的生产 Neon），生产写入门禁就被长期静默旁路，
// 违背「每次显式授权」。故下方加载循环遇到这些键一律 skip（不修改 backend/.env 本身）。
const RUNTIME_ONLY_KEYS = new Set(['MIGRATE_ALLOW_PROD', 'MIGRATE_DRY_RUN']);
const DB_URL_KEYS = new Set(['POSTGRES_URL_NON_POOLING', 'DATABASE_URL_UNPOOLED', 'DATABASE_URL']);
const hasCliDbUrl = [...DB_URL_KEYS].some((k) => Boolean(process.env[k]));
const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) {
	for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
		const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\S.*)\s*$/);
		if (!match) continue;
		// M1：运行时专属开关（门禁 / dry-run）绝不从 .env 注入，防门禁被静默旁路
		if (RUNTIME_ONLY_KEYS.has(match[1])) continue;
		// 若命令行已显式传入任何数据库连接串，禁止 .env 回填更高优先级的连接串以免误击生产库
		if (hasCliDbUrl && DB_URL_KEYS.has(match[1])) continue;
		let value = match[2];
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		if (process.env[match[1]] === undefined) {
			process.env[match[1]] = value;
		}
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// 权威 DDL 源 + 内容级防漂移守卫 + dry-run 预览 + 生产写入门禁
// 顺序保证：守卫、dry-run、门禁三者全部在建立任何 DB 连接之前完成——
// dry-run 与门禁拒绝路径对生产库零交互（不解析/不连接/不查询）。
// ─────────────────────────────────────────────────────────────────────────────

// schema.sql 是唯一权威 DDL 源；脚本内声明「期望结构」，由守卫做内容级比对。
const schemaPath = path.join(__dirname, '..', 'schema.sql');
const ddl = fs.readFileSync(schemaPath, 'utf8');

// 期望结构（单一声明）：17 张表、14 个索引（含目标表）、向量列维度不变量。
const EXPECTED_TABLES = [
	'users',
	'tags',
	'tasks',
	'task_completions',
	'kb_items',
	'chat_sessions',
	'chat_messages',
	'user_memories',
	'plan_runs',
	'plan_task_effects',
	'plan_step_events',
	'chat_turns',
	'chat_tool_effects',
	'chat_step_events',
	'ai_usage_ledger',
	'user_feedback',
	'task_execution_logs',
] as const;
const EXPECTED_INDEXES: Readonly<Record<string, string>> = {
	idx_tasks_user: 'tasks',
	idx_tags_user: 'tags',
	idx_task_completions_user_day: 'task_completions',
	idx_kb_user: 'kb_items',
	idx_chat_sessions_user: 'chat_sessions',
	idx_chat_messages_session: 'chat_messages',
	idx_user_memories_user: 'user_memories',
	idx_plan_runs_user_session: 'plan_runs',
	idx_plan_step_events_run: 'plan_step_events',
	idx_chat_turns_session: 'chat_turns',
	idx_chat_step_events_run: 'chat_step_events',
	idx_ai_usage_user_day: 'ai_usage_ledger',
	idx_user_feedback_user: 'user_feedback',
	idx_task_exec_logs_user_day: 'task_execution_logs',
};
const EXPECTED_EMBEDDING_DIM = 1024;
// embedding 必须为 vector(1024) 的关键表（与 embed dimensions / repo 落库字面量一致）
const EXPECTED_EMBEDDING_TABLES = ['kb_items', 'user_memories'] as const;

// ── 通用工具：整行 SQL 注释剥离（守卫与 dry-run 复用，保证对注释处理一致）──
// 仅剥离「整行以 -- 开头」的注释；行内尾注释（如 msg_count 后的 -- DEPRECATED）保留，
// 因为它附着在真实 DDL 行上、不影响表/索引抽取。这样被注释掉的 DDL（如逃生门 HNSW 索引、
// 评审注入的 -- CREATE TABLE ...）绝不会被守卫误计。
function stripLineComments(sqlText: string): string {
	return sqlText
		.split(/\r?\n/)
		.filter((l) => !/^\s*--/.test(l))
		.join('\n');
}

// ── L2：flush 后再退出 ──
// Windows/CI 下 stdout/stderr 被重定向到管道/文件时，console.log/error 之后立即 process.exit()
// 可能丢失末尾尚未 flush 的行——而 dry-run 的唯一职责就是打印完整预览清单。
// 做法：先挂 process.exitCode，再各写一个空串并等待其回调（回调在此前所有排队写入 flush 完成后触发），
// 最后退出，确保预览清单与门禁/守卫诊断完整落盘、且退出码正确。
async function flushAndExit(code: number): Promise<never> {
	process.exitCode = code;
	await Promise.all([
		new Promise<void>((resolve) => void process.stdout.write('', () => resolve())),
		new Promise<void>((resolve) => void process.stderr.write('', () => resolve())),
	]);
	return process.exit(code);
}

// ── schema.sql 轻量解析（抽取前先剥离整行注释，无需完整 SQL parser）──
function extractTables(sqlText: string): string[] {
	return [
		...stripLineComments(sqlText).matchAll(
			/CREATE TABLE IF NOT EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)/gi,
		),
	].map((m) => m[1]);
}
function extractIndexes(sqlText: string): Array<{ name: string; table: string }> {
	return [
		...stripLineComments(sqlText).matchAll(
			/CREATE INDEX IF NOT EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)\s+ON\s+([A-Za-z_][A-Za-z0-9_]*)/gi,
		),
	].map((m) => ({ name: m[1], table: m[2] }));
}
// 取某张表从 "CREATE TABLE IF NOT EXISTS <t> (" 到首个 "\n);" 的定义体（体内不含 "\n);"）
function tableBody(sqlText: string, table: string): string | null {
	const marker = `CREATE TABLE IF NOT EXISTS ${table} (`;
	const start = sqlText.indexOf(marker);
	if (start < 0) return null;
	const end = sqlText.indexOf('\n);', start);
	return end < 0 ? null : sqlText.slice(start, end + 3);
}

// ── 内容级防漂移守卫（必须在任何 DB 连接之前运行；对整行注释不敏感，与 dry-run 一致）──
async function guardSchema(rawSqlText: string): Promise<void> {
	// L1：抽取/比对前先剥离整行注释，避免被注释掉的 DDL 造成脆弱耦合
	const sqlText = stripLineComments(rawSqlText);
	const problems: string[] = [];
	const tables = extractTables(sqlText);
	const indexes = extractIndexes(sqlText);
	const expectedTables: readonly string[] = EXPECTED_TABLES;

	// (a) 数量（保留旧守卫语义）
	if (
		tables.length !== EXPECTED_TABLES.length ||
		indexes.length !== Object.keys(EXPECTED_INDEXES).length
	) {
		problems.push(
			`数量不符：期望 ${EXPECTED_TABLES.length} 表 + ${Object.keys(EXPECTED_INDEXES).length} 索引，实际 ${tables.length} 表 + ${indexes.length} 索引`,
		);
	}
	// (b) 表名集合（改名 / 增删即分叉）
	const actualTables = new Set(tables);
	for (const t of EXPECTED_TABLES) if (!actualTables.has(t)) problems.push(`缺失表：${t}`);
	for (const t of tables) if (!expectedTables.includes(t)) problems.push(`意外新增/改名表：${t}`);
	// (c) 索引名 + 目标表（改名 / 增删 / 目标表漂移即分叉）
	const actualIdx = new Map(indexes.map((i) => [i.name, i.table]));
	for (const [name, tbl] of Object.entries(EXPECTED_INDEXES)) {
		if (!actualIdx.has(name)) problems.push(`缺失索引：${name}（应建于 ${tbl}）`);
		else if (actualIdx.get(name) !== tbl)
			problems.push(`索引 ${name} 目标表漂移：期望 ${tbl}，实际 ${actualIdx.get(name)}`);
	}
	for (const name of actualIdx.keys())
		if (!(name in EXPECTED_INDEXES)) problems.push(`意外新增/改名索引：${name}`);
	// (d) 关键列类型不变量：embedding 必须是 vector(1024)
	for (const tbl of EXPECTED_EMBEDDING_TABLES) {
		const body = tableBody(sqlText, tbl);
		if (!body) {
			problems.push(
				`无法解析表 ${tbl} 的定义体（缺少 "CREATE TABLE IF NOT EXISTS ${tbl} (" 或换行+");" 结束标记）`,
			);
			continue;
		}
		const m = body.match(/embedding\s+(vector\s*\(\s*\d+\s*\))/i);
		if (!m) problems.push(`${tbl}.embedding 列缺失或未声明 vector 类型`);
		else if (m[1].replace(/\s+/g, '').toLowerCase() !== `vector(${EXPECTED_EMBEDDING_DIM})`)
			problems.push(
				`${tbl}.embedding 类型漂移：期望 vector(${EXPECTED_EMBEDDING_DIM})，实际 ${m[1]}`,
			);
	}
	// (e) F1：曾经只存在于脚本、schema.sql 缺失的加性 DDL 现须由 schema.sql 权威声明
	if (!/CREATE EXTENSION IF NOT EXISTS\s+vector/i.test(sqlText))
		problems.push('schema.sql 缺少 CREATE EXTENSION IF NOT EXISTS vector');
	const usersBody = tableBody(sqlText, 'users');
	if (usersBody && !/last_care_at\s+TIMESTAMPTZ/i.test(usersBody))
		problems.push('users.last_care_at TIMESTAMPTZ 未由 schema.sql 权威声明');

	if (problems.length > 0) {
		console.error('[init-schema] schema.sql 内容级防漂移守卫失败（与脚本期望结构分叉）：');
		for (const p of problems) console.error(`  - ${p}`);
		console.error(
			'[init-schema] 请让 schema.sql 与 EXPECTED_TABLES / EXPECTED_INDEXES / 关键列类型保持一致后重试。守卫在任何 DB 连接之前运行（先于 dry-run 与门禁），未对数据库产生任何影响。',
		);
		await flushAndExit(1);
	}
	console.log(
		`[init-schema] 内容级防漂移守卫通过（${EXPECTED_TABLES.length} 表 / ${Object.keys(EXPECTED_INDEXES).length} 索引 + embedding=vector(1024) / vector 扩展 / users.last_care_at 均与期望一致）`,
	);
}

await guardSchema(ddl);

// ── dry-run：只按顺序打印将要执行的 DDL/DML 清单，然后退出；绝不连接任何数据库 ──
const dryRun = process.argv.includes('--dry-run') || process.env.MIGRATE_DRY_RUN === '1';
if (dryRun) {
	console.log(
		'[init-schema] DRY-RUN：仅打印有序 DDL/DML 清单——不解析连接串、不建立 neon 连接、不执行任何查询或自检 SELECT，对生产零交互。',
	);
	let n = 0;
	const step = (label: string, text: string): void => {
		n += 1;
		console.log('');
		console.log(`[${String(n).padStart(2, '0')}] (${label})`);
		console.log(text);
	};
	// (1) schema.sql 权威 DDL（先剥离整行注释，再按分号切分；复用守卫同款 stripLineComments，二者对注释处理一致）
	for (const raw of stripLineComments(ddl).split(';')) {
		const stmt = raw.trim();
		if (!stmt) continue;
		step('schema.sql', `${stmt};`);
	}
	// (2) 对存量表的加性补列 / 占位用户 DML（与下方硬编码执行序列一致：schema.sql 建表对已存在的表是 no-op，
	//     存量库补列必须靠 ADD COLUMN IF NOT EXISTS）。此清单仅用于预览，实际执行仍是下方硬编码 tagged template。
	const EXTRA_STEPS: Array<[string, string]> = [
		[
			'占位本地用户 · 幂等 upsert',
			"INSERT INTO users (id, username, password_hash) VALUES ('00000000-0000-0000-0000-000000000001', '__local__', '__no_auth__') ON CONFLICT (id) DO NOTHING;",
		],
		[
			'chat_messages 模型用量明细',
			'ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS usage_details JSONB;',
		],
		['users 存量表补列', 'ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT;'],
		['users 存量表补列', 'ALTER TABLE users ADD COLUMN IF NOT EXISTS motto TEXT;'],
		['users 存量表补列', 'ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar TEXT;'],
		['users 存量表补列', 'ALTER TABLE users ADD COLUMN IF NOT EXISTS dashscope_key_enc TEXT;'],
		[
			'users 存量表补列',
			'ALTER TABLE users ADD COLUMN IF NOT EXISTS last_care_at TIMESTAMPTZ;',
		],
		[
			'users 存量表补列',
			'ALTER TABLE users ADD COLUMN IF NOT EXISTS wx_openid VARCHAR(64) UNIQUE;',
		],
		[
			'chat_messages 存量表补列',
			'ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS seq BIGINT GENERATED ALWAYS AS IDENTITY;',
		],
		[
			'tasks 存量表补列',
			"ALTER TABLE tasks ADD COLUMN IF NOT EXISTS recurrence TEXT NOT NULL DEFAULT 'once' CHECK (recurrence IN ('once','daily'));",
		],
		[
			'user_memories 记忆治理补列',
			"ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('hard','normal','low'));",
		],
		[
			'user_memories 记忆治理补列',
			"ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','expired'));",
		],
		[
			'user_memories 记忆治理补列',
			'ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS topic_key TEXT;',
		],
		[
			'user_memories 记忆治理补列',
			'ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;',
		],
		[
			'user_memories 记忆治理补列',
			'ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS supersedes_id UUID;',
		],
		[
			'user_memories 记忆治理补列',
			"ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'agent' CHECK (source IN ('user_explicit','agent','blocker_feedback','plan_edit'));",
		],
	];
	for (const [label, text] of EXTRA_STEPS) step(label, text);
	console.log('');
	console.log(
		`[init-schema] DRY-RUN 结束：共 ${n} 条 DDL/DML。未连接数据库、未执行任何写入或查询（自检 SELECT 属只读校验，不在预览清单内）。`,
	);
	// L2：flush 完整预览清单后再退出（防 Windows/CI 管道重定向下末尾行被截断）
	await flushAndExit(0);
}

// ── 解析连接串（仅真实执行路径需要；dry-run 已在上方退出，绝不会走到这里）──
const url =
	process.env.POSTGRES_URL_NON_POOLING ??
	process.env.DATABASE_URL_UNPOOLED ??
	process.env.DATABASE_URL;
if (!url) {
	console.error(
		'[init-schema] 未找到连接串（POSTGRES_URL_NON_POOLING / DATABASE_URL_UNPOOLED / DATABASE_URL）',
	);
	process.exit(1); // 保留 process.exit：其 never 返回类型让 TS 将 url 收窄为 string
}

// ── 从连接串解析目标的「非密钥」部分（host + db），绝不打印用户名/密码/凭据 ──
function describeTarget(connStr: string): { host: string; db: string } {
	try {
		const u = new URL(connStr);
		return {
			host: u.hostname || '(未知)',
			db: decodeURIComponent(u.pathname.replace(/^\//, '')) || '(未知)',
		};
	} catch {
		return { host: '(无法解析)', db: '(无法解析)' };
	}
}
const target = describeTarget(url);

// ── 生产写入门禁：必须显式 opt-in（非交互环境变量，兼容 CI/CD）才允许写入配置好的库 ──
if (process.env.MIGRATE_ALLOW_PROD !== '1') {
	console.error(
		'[init-schema] 已拒绝：迁移会对配置好的（生产）数据库执行写入，但缺少显式授权标志 MIGRATE_ALLOW_PROD=1。',
	);
	console.error(`[init-schema] 目标库（非密钥）：host=${target.host} db=${target.db}`);
	console.error(
		'[init-schema] 如确需写入，请设置 MIGRATE_ALLOW_PROD=1 后重试（CI/CD 中置于 deploy 之前）；只想预览请运行 migrate:dry（--dry-run 或 MIGRATE_DRY_RUN=1，不连接数据库）。',
	);
	console.error('[init-schema] 门禁在建立任何 DB 连接之前触发，未对数据库产生任何影响。');
	await flushAndExit(1);
}
console.log(
	`[init-schema] 已授权写入（MIGRATE_ALLOW_PROD=1）。目标库（非密钥）：host=${target.host} db=${target.db}`,
);

// 门禁通过后才初始化兼容 Neon HTTP / 标准 TCP PG 的连接；此前的守卫 / dry-run / 门禁均零 DB 交互。
installNeonTcpBridge();
const sql = neon(url);

/**
 * 逐条执行 schema.sql 的 DDL。
 * ⚠️ 实测该环境下两条执行路径行为不同：
 * - sql.unsafe()（HTTP 路径）返回成功但 DDL 静默不落库；
 * - tagged template（WebSocket 路径）正常。
 * 且驱动按语句文本做进程级 prepared-statement 缓存，动态拼参的通用包装会撞缓存
 * （08P01: bind 参数数不匹配），因此逐条写死为独立模板调用（与 schema.sql 一一对应）。
 */
await sql`CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY, username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  display_name TEXT, motto TEXT, avatar TEXT, dashscope_key_enc TEXT
)`;
console.log('[init-schema] (1) CREATE TABLE users ... OK');

await sql`CREATE TABLE IF NOT EXISTS tags (
  id UUID PRIMARY KEY, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, color TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, name)
)`;
console.log('[init-schema] (2) CREATE TABLE tags ... OK');

await sql`CREATE TABLE IF NOT EXISTS tasks (
  id UUID PRIMARY KEY, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL, description TEXT,
  completed BOOLEAN NOT NULL DEFAULT false,
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high')),
  recurrence TEXT NOT NULL DEFAULT 'once' CHECK (recurrence IN ('once','daily')),
  due_date TEXT,
  tag_ids UUID[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;
console.log('[init-schema] (3) CREATE TABLE tasks ... OK');

await sql`CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id)`;
console.log('[init-schema] (4) CREATE INDEX idx_tasks_user ... OK');

await sql`CREATE INDEX IF NOT EXISTS idx_tags_user  ON tags(user_id)`;
console.log('[init-schema] (5) CREATE INDEX idx_tags_user ... OK');

// 执行后自检：全部业务表必须真实存在（防御执行路径静默失败；三期 kb_items / 四期三表在下方各段建好后再逐一自检）
const tables = (await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`) as Array<{
	tablename: string;
}>;
const names = new Set(tables.map((t) => t.tablename));
for (const required of ['users', 'tags', 'tasks']) {
	if (!names.has(required)) {
		console.error(`[init-schema] 自检失败：表 ${required} 不存在`);
		process.exit(1);
	}
}
console.log('[init-schema] schema.sql 执行成功（全部 IF NOT EXISTS，可重复执行）');

// 阶段 1 占位用户：tags/tasks 的 user_id 外键指向 users 表，
// 本阶段 userId 恒为 'local'，映射到固定哨兵 UUID（幂等 upsert）。
// 阶段 2 引入真实鉴权后，真实请求都会携带真实用户 UUID。
const LOCAL_USER_ID = '00000000-0000-0000-0000-000000000001';
await sql`
	INSERT INTO users (id, username, password_hash)
	VALUES (${LOCAL_USER_ID}, '__local__', '__no_auth__')
	ON CONFLICT (id) DO NOTHING`;
console.log(`[init-schema] 本地占位用户就绪：${LOCAL_USER_ID}`);

// AI 升级一期预留：pgvector 扩展（二期 embed/相似检索用），幂等。
// 同样走 tagged template（sql.unsafe() 在本环境静默不落库）。
// F1：该语句现已由 schema.sql 权威声明（CREATE EXTENSION IF NOT EXISTS vector）并被内容级守卫校验；
// CREATE EXTENSION 既非表也非索引，不影响表 / 索引的数量与集合比对。
await sql`CREATE EXTENSION IF NOT EXISTS vector`;
const ext = (await sql`SELECT extname FROM pg_extension WHERE extname = 'vector'`) as Array<{
	extname: string;
}>;
if (ext.length === 0) {
	console.error('[init-schema] 自检失败：vector 扩展不存在');
	process.exit(1);
}
console.log('[init-schema] (extra) CREATE EXTENSION vector ... OK');

// 二期阶段 1：users 表新增个人信息 + 自带密钥列（对存量表幂等补列）。
// 逐条写死为独立模板调用（防 prepared-statement 缓存；不用 sql.unsafe()）。
await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT`;
await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS motto TEXT`;
await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar TEXT`;
await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS dashscope_key_enc TEXT`;

// 自检：4 列必须真实存在于 information_schema（防御执行路径静默失败）
const cols = (await sql`
	SELECT column_name FROM information_schema.columns
	WHERE table_schema = 'public' AND table_name = 'users'`) as Array<{ column_name: string }>;
const colNames = new Set(cols.map((c) => c.column_name));
for (const required of ['display_name', 'motto', 'avatar', 'dashscope_key_enc']) {
	if (!colNames.has(required)) {
		console.error(`[init-schema] 自检失败：users 表缺少列 ${required}`);
		process.exit(1);
	}
}
console.log('[init-schema] (extra) users 个人信息/密钥 4 列 ... OK');

// 三期阶段 1：个人知识库表（依赖上方 extra 段已建好的 vector 扩展）。
// 逐条写死为独立模板调用（防 prepared-statement 缓存；不用 sql.unsafe()），与 schema.sql 一一对应。
await sql`CREATE TABLE IF NOT EXISTS kb_items (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT,
  content TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('note','pdf','task','image')),
  source_ref TEXT,
  content_hash TEXT NOT NULL,
  embedding vector(1024),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, content_hash)
)`;
console.log('[init-schema] (extra) CREATE TABLE kb_items ... OK');

await sql`CREATE INDEX IF NOT EXISTS idx_kb_user ON kb_items(user_id)`;
console.log('[init-schema] (extra) CREATE INDEX idx_kb_user ... OK');

// 自检：表 / embedding 列 / 索引必须真实存在（防御执行路径静默失败），任一失败 exit(1)
const kbTables =
	(await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'kb_items'`) as unknown[];
if (kbTables.length === 0) {
	console.error('[init-schema] 自检失败：表 kb_items 不存在');
	process.exit(1);
}
const kbCols = (await sql`
	SELECT column_name FROM information_schema.columns
	WHERE table_schema = 'public' AND table_name = 'kb_items' AND column_name = 'embedding'`) as unknown[];
if (kbCols.length === 0) {
	console.error('[init-schema] 自检失败：kb_items 缺少 embedding 列');
	process.exit(1);
}
// 自检：向量维度必须是 1024（与 embed 请求 dimensions / kb-repo 落库字面量一致）。
// 纯查询语句：不含 CREATE TABLE / CREATE INDEX 字样，不干扰上方防漂移计数；照例不用 sql.unsafe()。
const embTypes = (await sql`
	SELECT format_type(atttypid, atttypmod) AS embedding_type
	FROM pg_attribute
	WHERE attrelid = 'kb_items'::regclass AND attname = 'embedding'`) as Array<{
	embedding_type: string;
}>;
if (embTypes.length === 0 || embTypes[0].embedding_type !== 'vector(1024)') {
	console.error(
		`[init-schema] 自检失败：kb_items.embedding 类型为 ${embTypes[0]?.embedding_type ?? '（无）'}，期望 vector(1024)`,
	);
	process.exit(1);
}
const kbIdx = (await sql`
	SELECT indexname FROM pg_indexes
	WHERE schemaname = 'public' AND tablename = 'kb_items' AND indexname = 'idx_kb_user'`) as unknown[];
if (kbIdx.length === 0) {
	console.error('[init-schema] 自检失败：索引 idx_kb_user 不存在');
	process.exit(1);
}
console.log('[init-schema] (extra) kb_items 自检（表/列/维度/索引）... OK');

// 四期阶段 1：陪伴型 Agent——会话 / 消息 / 用户记忆（依赖上方 extra 段已建好的 vector 扩展）。
// 逐条写死为独立模板调用（防 prepared-statement 缓存；不用 sql.unsafe()），与 schema.sql 一一对应。
await sql`CREATE TABLE IF NOT EXISTS chat_sessions (
  id UUID PRIMARY KEY, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT, summary TEXT, msg_count INT NOT NULL DEFAULT 0,
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;
console.log('[init-schema] (extra) CREATE TABLE chat_sessions ... OK');

await sql`CREATE INDEX IF NOT EXISTS idx_chat_sessions_user ON chat_sessions(user_id, last_active_at DESC)`;
console.log('[init-schema] (extra) CREATE INDEX idx_chat_sessions_user ... OK');

await sql`CREATE TABLE IF NOT EXISTS chat_messages (
  id UUID PRIMARY KEY, session_id UUID NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user','assistant','tool')),
  content TEXT NOT NULL, tool_calls JSONB, usage_details JSONB,
  tokens_in INT, tokens_out INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;
console.log('[init-schema] (extra) CREATE TABLE chat_messages ... OK');

await sql`CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, created_at)`;
console.log('[init-schema] (extra) CREATE INDEX idx_chat_messages_session ... OK');

// 四期收尾修复轮 C2（纯加性迁移，不动任何索引）：chat_messages 加 seq BIGINT GENERATED ALWAYS AS IDENTITY，
// 消息顺序改由 (created_at DESC, seq DESC) 决定，消除同批 created_at 相同行的随机序。
// 独立 tagged template（严禁 sql.unsafe()，该环境静默不落库）；对存量表幂等补列，GENERATED ALWAYS 列绝不出现在 INSERT。
await sql`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS usage_details JSONB`;
await sql`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS seq BIGINT GENERATED ALWAYS AS IDENTITY`;
console.log('[init-schema] (extra) ALTER TABLE chat_messages ADD COLUMN seq ... OK');

await sql`CREATE TABLE IF NOT EXISTS user_memories (
  id UUID PRIMARY KEY, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('fact','preference','observation','recap')),
  content TEXT NOT NULL, content_hash TEXT NOT NULL,
  embedding vector(1024), confidence REAL,
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('hard','normal','low')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','expired')),
  topic_key TEXT,
  expires_at TIMESTAMPTZ,
  supersedes_id UUID,
  source TEXT NOT NULL DEFAULT 'agent' CHECK (source IN ('user_explicit','agent','blocker_feedback','plan_edit')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, content_hash)
)`;
console.log('[init-schema] (extra) CREATE TABLE user_memories ... OK');

await sql`CREATE INDEX IF NOT EXISTS idx_user_memories_user ON user_memories(user_id)`;
console.log('[init-schema] (extra) CREATE INDEX idx_user_memories_user ... OK');

await sql`ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('hard','normal','low'))`;
await sql`ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','expired'))`;
await sql`ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS topic_key TEXT`;
await sql`ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ`;
await sql`ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS supersedes_id UUID`;
await sql`ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'agent' CHECK (source IN ('user_explicit','agent','blocker_feedback','plan_edit'))`;
console.log('[init-schema] (extra) ALTER TABLE user_memories governance columns ... OK');

// users 表补列：最近被关怀时间（存量表幂等补列，与二期补列段同款做法）。
await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_care_at TIMESTAMPTZ`;
await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS wx_openid VARCHAR(64) UNIQUE`;
console.log('[init-schema] (extra) ALTER TABLE users ADD COLUMN wx_openid ... OK');

// 五期阶段 1：每日待办——tasks 加 recurrence 列 + 新建 task_completions 完成历史表。
// 逐条写死为独立模板调用（防 prepared-statement 缓存；严禁 sql.unsafe()，该环境 DDL 静默不落库），与 schema.sql 一一对应。
// ⚠️ 上方 core 段的 CREATE TABLE IF NOT EXISTS tasks 对已存在的表是 no-op：只改 DDL 文本不会给存量库补列，
//    故必须用 ADD COLUMN IF NOT EXISTS 内联匿名 CHECK 幂等补列（决策 4：PG 对列级 CHECK 默认自动命名即
//    tasks_recurrence_check；显式具名会逼走非幂等的 ALTER ADD CONSTRAINT → 42710 → 被 db.ts 的 withRetry
//    白重试 3 次后抛出 → init-schema 失败，直接违背「可重复执行」承诺）。
await sql`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS recurrence TEXT NOT NULL DEFAULT 'once' CHECK (recurrence IN ('once','daily'))`;
console.log('[init-schema] (extra) ALTER TABLE tasks ADD COLUMN recurrence ... OK');

await sql`CREATE TABLE IF NOT EXISTS task_completions (
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, day)
)`;
console.log('[init-schema] (extra) CREATE TABLE task_completions ... OK');

await sql`CREATE INDEX IF NOT EXISTS idx_task_completions_user_day ON task_completions(user_id, day DESC, task_id)`;
console.log('[init-schema] (extra) CREATE INDEX idx_task_completions_user_day ... OK');

await sql`CREATE TABLE IF NOT EXISTS plan_runs (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id UUID REFERENCES chat_sessions(id) ON DELETE SET NULL,
  request_hash TEXT NOT NULL, goal TEXT NOT NULL, model TEXT NOT NULL,
  week_start TEXT,
  kind TEXT NOT NULL DEFAULT 'weekly_legacy' CHECK (kind IN ('goal','weekly_legacy')),
  target_date TEXT,
  draft_version INT NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('generating','awaiting_approval','executing','failed','completed','rejected')),
  draft JSONB, approved JSONB,
  lease_token UUID, lease_expires_at TIMESTAMPTZ,
  error_code TEXT, error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;
await sql`ALTER TABLE plan_runs ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'weekly_legacy' CHECK (kind IN ('goal','weekly_legacy'))`;
await sql`ALTER TABLE plan_runs ADD COLUMN IF NOT EXISTS target_date TEXT`;
await sql`ALTER TABLE plan_runs ADD COLUMN IF NOT EXISTS draft_version INT NOT NULL DEFAULT 1`;
await sql`ALTER TABLE plan_runs ALTER COLUMN week_start DROP NOT NULL`;
await sql`CREATE INDEX IF NOT EXISTS idx_plan_runs_user_session ON plan_runs(user_id, session_id, created_at DESC)`;
await sql`CREATE TABLE IF NOT EXISTS plan_task_effects (
  run_id UUID NOT NULL REFERENCES plan_runs(id) ON DELETE CASCADE,
  item_id UUID NOT NULL,
  task_id UUID NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, item_id)
)`;
await sql`CREATE TABLE IF NOT EXISTS plan_step_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES plan_runs(id) ON DELETE CASCADE,
  step TEXT NOT NULL, status TEXT NOT NULL,
  duration_ms INT NOT NULL DEFAULT 0, model TEXT,
  tokens_in INT, tokens_out INT, error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;
await sql`CREATE INDEX IF NOT EXISTS idx_plan_step_events_run ON plan_step_events(run_id, created_at)`;
console.log('[init-schema] (extra) weekly plan tables ... OK');

await sql`CREATE TABLE IF NOT EXISTS chat_turns (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_turn_id UUID,
  session_id UUID REFERENCES chat_sessions(id) ON DELETE SET NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','failed','completed','outcome_unknown')),
  lease_token UUID,
  lease_expires_at TIMESTAMPTZ,
  result JSONB,
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, client_turn_id)
)`;
await sql`CREATE INDEX IF NOT EXISTS idx_chat_turns_session ON chat_turns(user_id, session_id, created_at DESC)`;
await sql`CREATE TABLE IF NOT EXISTS chat_tool_effects (
  run_id UUID NOT NULL REFERENCES chat_turns(id) ON DELETE CASCADE,
  tool_call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  resource_id UUID NOT NULL,
  result JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, tool_call_id)
)`;
await sql`CREATE TABLE IF NOT EXISTS chat_step_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES chat_turns(id) ON DELETE CASCADE,
  step TEXT NOT NULL, status TEXT NOT NULL,
  duration_ms INT NOT NULL DEFAULT 0, model TEXT,
  tokens_in INT, tokens_out INT, error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;
await sql`CREATE INDEX IF NOT EXISTS idx_chat_step_events_run ON chat_step_events(run_id, created_at)`;
console.log('[init-schema] (extra) chat harness tables ... OK');

await sql`CREATE TABLE IF NOT EXISTS ai_usage_ledger (
  id UUID PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  feature TEXT NOT NULL,
  model TEXT NOT NULL,
  used_shared_key BOOLEAN NOT NULL DEFAULT false,
  tokens_in INT NOT NULL DEFAULT 0,
  tokens_out INT NOT NULL DEFAULT 0,
  cost_micros BIGINT NOT NULL DEFAULT 0,
  latency_ms INT NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('ok','failed','degraded')),
  error_code TEXT,
  request_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;
await sql`CREATE INDEX IF NOT EXISTS idx_ai_usage_user_day ON ai_usage_ledger(user_id, created_at DESC)`;
await sql`CREATE TABLE IF NOT EXISTS user_feedback (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('bug','ai_quality','feature','privacy','other')),
  content TEXT NOT NULL,
  context_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;
await sql`CREATE INDEX IF NOT EXISTS idx_user_feedback_user ON user_feedback(user_id, created_at DESC)`;
await sql`CREATE TABLE IF NOT EXISTS task_execution_logs (
  id UUID PRIMARY KEY,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason_code TEXT NOT NULL CHECK (reason_code IN ('too_big','blocked','time_conflict','low_energy','unclear','other')),
  note TEXT,
  day TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;
await sql`CREATE INDEX IF NOT EXISTS idx_task_exec_logs_user_day ON task_execution_logs(user_id, day DESC)`;
console.log('[init-schema] (extra) production readiness tables ... OK');

// 自检：旧表与可恢复计划业务表都必须真实存在，任一失败 exit(1)
const p4Tables = (await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`) as Array<{
	tablename: string;
}>;
const p4Names = new Set(p4Tables.map((t) => t.tablename));
for (const required of [
	'users',
	'tags',
	'tasks',
	'kb_items',
	'chat_sessions',
	'chat_messages',
	'user_memories',
	'task_completions',
	'plan_runs',
	'plan_task_effects',
	'plan_step_events',
	'chat_turns',
	'chat_tool_effects',
	'chat_step_events',
	'ai_usage_ledger',
	'user_feedback',
	'task_execution_logs',
]) {
	if (!p4Names.has(required)) {
		console.error(
			`[init-schema] 自检失败：表 ${required} 不存在（期望 ${EXPECTED_TABLES.length} 表）`,
		);
		process.exit(1);
	}
}
// 纯查询语句：不含 CREATE TABLE / CREATE INDEX 字样，不干扰上方防漂移计数；照例不用 sql.unsafe()。
const p4Idx = (await sql`
	SELECT indexname FROM pg_indexes
	WHERE schemaname = 'public' AND indexname IN (
		'idx_tasks_user', 'idx_tags_user', 'idx_kb_user',
		'idx_chat_sessions_user', 'idx_chat_messages_session', 'idx_user_memories_user',
		'idx_task_completions_user_day'
		, 'idx_plan_runs_user_session', 'idx_plan_step_events_run', 'idx_chat_turns_session', 'idx_chat_step_events_run',
		'idx_ai_usage_user_day', 'idx_user_feedback_user', 'idx_task_exec_logs_user_day'
	)`) as Array<{ indexname: string }>;
const p4IdxNames = new Set(p4Idx.map((i) => i.indexname));
for (const required of [
	'idx_tasks_user',
	'idx_tags_user',
	'idx_kb_user',
	'idx_chat_sessions_user',
	'idx_chat_messages_session',
	'idx_user_memories_user',
	'idx_task_completions_user_day',
	'idx_plan_runs_user_session',
	'idx_plan_step_events_run',
	'idx_chat_turns_session',
	'idx_chat_step_events_run',
	'idx_ai_usage_user_day',
	'idx_user_feedback_user',
	'idx_task_exec_logs_user_day',
]) {
	if (!p4IdxNames.has(required)) {
		console.error(
			`[init-schema] 自检失败：索引 ${required} 不存在（期望 ${Object.keys(EXPECTED_INDEXES).length} 索引）`,
		);
		process.exit(1);
	}
}
const p4Cols = (await sql`
	SELECT table_name, column_name FROM information_schema.columns
	WHERE table_schema = 'public' AND (
		(table_name = 'chat_sessions' AND column_name IN ('id','user_id','title','summary','msg_count','last_active_at'))
		OR (table_name = 'chat_messages' AND column_name IN ('id','session_id','role','content','tool_calls','tokens_in','tokens_out','created_at','seq','usage_details'))
		OR (table_name = 'user_memories' AND column_name IN ('id','user_id','kind','content','content_hash','embedding','confidence','priority','status','topic_key','expires_at','supersedes_id','source','created_at'))
		OR (table_name = 'users' AND column_name IN ('last_care_at', 'wx_openid'))
		OR (table_name = 'tasks' AND column_name = 'recurrence')
		OR (table_name = 'task_completions' AND column_name IN ('task_id','user_id','day','created_at'))
		OR (table_name = 'plan_runs' AND column_name IN ('kind','target_date','draft_version','week_start'))
		OR (table_name = 'chat_turns' AND column_name IN ('id','user_id','client_turn_id','session_id','request_hash','status','lease_token','lease_expires_at','result','error_code'))
		OR (table_name = 'chat_tool_effects' AND column_name IN ('run_id','tool_call_id','tool_name','resource_id','result'))
		OR (table_name = 'chat_step_events' AND column_name IN ('id','run_id','step','status','duration_ms','model','tokens_in','tokens_out','error_code'))
	)`) as Array<{ table_name: string; column_name: string }>;
const p4ColKeys = new Set(p4Cols.map((c) => `${c.table_name}.${c.column_name}`));
for (const required of [
	'chat_sessions.id',
	'chat_sessions.user_id',
	'chat_sessions.title',
	'chat_sessions.summary',
	'chat_sessions.msg_count',
	'chat_sessions.last_active_at',
	'chat_messages.id',
	'chat_messages.session_id',
	'chat_messages.role',
	'chat_messages.content',
	'chat_messages.tool_calls',
	'chat_messages.tokens_in',
	'chat_messages.tokens_out',
	'chat_messages.created_at',
	'chat_messages.seq',
	'chat_messages.usage_details',
	'user_memories.id',
	'user_memories.user_id',
	'user_memories.kind',
	'user_memories.content',
	'user_memories.content_hash',
	'user_memories.embedding',
	'user_memories.confidence',
	'user_memories.priority',
	'user_memories.status',
	'user_memories.topic_key',
	'user_memories.expires_at',
	'user_memories.supersedes_id',
	'user_memories.source',
	'user_memories.created_at',
	'users.last_care_at',
	'users.wx_openid',
	// 五期：每日待办（tasks.recurrence + task_completions 全列）
	'tasks.recurrence',
	'task_completions.task_id',
	'task_completions.user_id',
	'task_completions.day',
	'plan_runs.kind',
	'plan_runs.target_date',
	'plan_runs.draft_version',
	'plan_runs.week_start',
	'chat_turns.id',
	'chat_turns.user_id',
	'chat_turns.client_turn_id',
	'chat_turns.session_id',
	'chat_turns.request_hash',
	'chat_turns.status',
	'chat_turns.lease_token',
	'chat_turns.lease_expires_at',
	'chat_turns.result',
	'chat_turns.error_code',
	'chat_tool_effects.run_id',
	'chat_tool_effects.tool_call_id',
	'chat_tool_effects.tool_name',
	'chat_tool_effects.resource_id',
	'chat_tool_effects.result',
	'chat_step_events.id',
	'chat_step_events.run_id',
	'chat_step_events.step',
	'chat_step_events.status',
	'chat_step_events.duration_ms',
	'chat_step_events.model',
	'chat_step_events.tokens_in',
	'chat_step_events.tokens_out',
	'chat_step_events.error_code',
	'task_completions.created_at',
]) {
	if (!p4ColKeys.has(required)) {
		console.error(`[init-schema] 自检失败：缺少列 ${required}`);
		process.exit(1);
	}
}
// 记忆向量维度必须与 kb 一致（embed dimensions / memory-repo 落库字面量）
const memEmbTypes = (await sql`
	SELECT format_type(atttypid, atttypmod) AS embedding_type
	FROM pg_attribute
	WHERE attrelid = 'user_memories'::regclass AND attname = 'embedding'`) as Array<{
	embedding_type: string;
}>;
if (memEmbTypes.length === 0 || memEmbTypes[0].embedding_type !== 'vector(1024)') {
	console.error(
		`[init-schema] 自检失败：user_memories.embedding 类型为 ${memEmbTypes[0]?.embedding_type ?? '（无）'}，期望 vector(1024)`,
	);
	process.exit(1);
}
console.log(
	`[init-schema] 自检（${EXPECTED_TABLES.length} 表 / 关键列 / ${Object.keys(EXPECTED_INDEXES).length} 索引 / vector(1024) / last_care_at / recurrence）... OK`,
);

console.log('[init-schema] 完成');
await closeNeonTcpPools();
