import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { neon } from '@neondatabase/serverless';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 脚本内自行读取 ../.env（最稳：不依赖 tsx/node 的 --env-file 参数行为）
// 已存在的环境变量优先，不被 .env 覆盖
const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) {
	for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
		const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\S.*)\s*$/);
		if (!match) continue;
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

const url =
	process.env.POSTGRES_URL_NON_POOLING ??
	process.env.DATABASE_URL_UNPOOLED ??
	process.env.DATABASE_URL;
if (!url) {
	console.error(
		'[init-schema] 未找到连接串（POSTGRES_URL_NON_POOLING / DATABASE_URL_UNPOOLED / DATABASE_URL）',
	);
	process.exit(1);
}

const sql = neon(url);

// 读取 schema.sql 作为权威 DDL 源：校验语句构成与下方硬编码执行序列一致（防漂移）
const ddl = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
const tableCount = (ddl.match(/CREATE TABLE IF NOT EXISTS/g) ?? []).length;
const indexCount = (ddl.match(/CREATE INDEX IF NOT EXISTS/g) ?? []).length;
if (tableCount !== 8 || indexCount !== 7) {
	console.error(
		`[init-schema] schema.sql 结构变更（期望 8 表 + 7 索引，实际 ${tableCount} 表 + ${indexCount} 索引），请同步更新本脚本`,
	);
	process.exit(1);
}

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
// 同样走 tagged template（sql.unsafe() 在本环境静默不落库）；未写入 schema.sql，
// 故不破坏上方表/索引数量的防漂移校验。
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
  content TEXT NOT NULL, tool_calls JSONB,
  tokens_in INT, tokens_out INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;
console.log('[init-schema] (extra) CREATE TABLE chat_messages ... OK');

await sql`CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, created_at)`;
console.log('[init-schema] (extra) CREATE INDEX idx_chat_messages_session ... OK');

// 四期收尾修复轮 C2（纯加性迁移，不动任何索引）：chat_messages 加 seq BIGINT GENERATED ALWAYS AS IDENTITY，
// 消息顺序改由 (created_at DESC, seq DESC) 决定，消除同批 created_at 相同行的随机序。
// 独立 tagged template（严禁 sql.unsafe()，该环境静默不落库）；对存量表幂等补列，GENERATED ALWAYS 列绝不出现在 INSERT。
await sql`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS seq BIGINT GENERATED ALWAYS AS IDENTITY`;
console.log('[init-schema] (extra) ALTER TABLE chat_messages ADD COLUMN seq ... OK');

await sql`CREATE TABLE IF NOT EXISTS user_memories (
  id UUID PRIMARY KEY, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('fact','preference','observation','recap')),
  content TEXT NOT NULL, content_hash TEXT NOT NULL,
  embedding vector(1024), confidence REAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, content_hash)
)`;
console.log('[init-schema] (extra) CREATE TABLE user_memories ... OK');

await sql`CREATE INDEX IF NOT EXISTS idx_user_memories_user ON user_memories(user_id)`;
console.log('[init-schema] (extra) CREATE INDEX idx_user_memories_user ... OK');

// users 表补列：最近被关怀时间（存量表幂等补列，与二期补列段同款做法）。
await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_care_at TIMESTAMPTZ`;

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

// 五期自检：8 表 / 新表关键列 / 7 索引 / 记忆向量维度 / users.last_care_at / tasks.recurrence 必须真实存在，任一失败 exit(1)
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
]) {
	if (!p4Names.has(required)) {
		console.error(`[init-schema] 自检失败：表 ${required} 不存在（期望 8 表）`);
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
]) {
	if (!p4IdxNames.has(required)) {
		console.error(`[init-schema] 自检失败：索引 ${required} 不存在（期望 7 索引）`);
		process.exit(1);
	}
}
const p4Cols = (await sql`
	SELECT table_name, column_name FROM information_schema.columns
	WHERE table_schema = 'public' AND (
		(table_name = 'chat_sessions' AND column_name IN ('id','user_id','title','summary','msg_count','last_active_at'))
		OR (table_name = 'chat_messages' AND column_name IN ('id','session_id','role','content','tool_calls','tokens_in','tokens_out','created_at','seq'))
		OR (table_name = 'user_memories' AND column_name IN ('id','user_id','kind','content','content_hash','embedding','confidence','created_at'))
		OR (table_name = 'users' AND column_name = 'last_care_at')
		OR (table_name = 'tasks' AND column_name = 'recurrence')
		OR (table_name = 'task_completions' AND column_name IN ('task_id','user_id','day','created_at'))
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
	'user_memories.id',
	'user_memories.user_id',
	'user_memories.kind',
	'user_memories.content',
	'user_memories.content_hash',
	'user_memories.embedding',
	'user_memories.confidence',
	'user_memories.created_at',
	'users.last_care_at',
	// 五期：每日待办（tasks.recurrence + task_completions 全列）
	'tasks.recurrence',
	'task_completions.task_id',
	'task_completions.user_id',
	'task_completions.day',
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
	'[init-schema] (extra) 五期自检（8 表 / 关键列 / 7 索引 / vector(1024) / last_care_at / recurrence）... OK',
);

console.log('[init-schema] 完成');
