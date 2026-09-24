-- pgvector 扩展：embedding vector(1024) 列类型依赖，必须先于任何建表；幂等。
-- CREATE EXTENSION 既非表也非索引，不影响 8 表 / 7 索引 的防漂移计数与集合比对。
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY, username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  display_name TEXT, motto TEXT, avatar TEXT, dashscope_key_enc TEXT,
  last_care_at TIMESTAMPTZ,
  wx_openid VARCHAR(64) UNIQUE
);
CREATE TABLE IF NOT EXISTS tags (
  id UUID PRIMARY KEY, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, color TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, name)
);
CREATE TABLE IF NOT EXISTS tasks (
  id UUID PRIMARY KEY, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL, description TEXT,
  completed BOOLEAN NOT NULL DEFAULT false,
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high')),
  recurrence TEXT NOT NULL DEFAULT 'once' CHECK (recurrence IN ('once','daily')),
  due_date TEXT,
  tag_ids UUID[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id);
CREATE INDEX IF NOT EXISTS idx_tags_user  ON tags(user_id);
-- 五期：每日待办完成历史（一行 = 某任务在某个北京时间日打过一次勾；doneToday 与 streak 全部由此表派生，tasks.completed 对每日任务恒 false、永不写入）
CREATE TABLE IF NOT EXISTS task_completions (
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, day)
);
CREATE INDEX IF NOT EXISTS idx_task_completions_user_day ON task_completions(user_id, day DESC, task_id);
-- 三期：个人知识库（一条目=一个向量；长文档入库前切块为多条普通条目）
CREATE TABLE IF NOT EXISTS kb_items (
  id UUID PRIMARY KEY, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT, content TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('note','pdf','task','image')),
  source_ref TEXT, content_hash TEXT NOT NULL,
  embedding vector(1024),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, content_hash)
);
CREATE INDEX IF NOT EXISTS idx_kb_user ON kb_items(user_id);
-- 四期阶段 1：陪伴型 Agent（会话 / 消息 / 用户记忆）
CREATE TABLE IF NOT EXISTS chat_sessions (
  id UUID PRIMARY KEY, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT, summary TEXT, msg_count INT NOT NULL DEFAULT 0, -- DEPRECATED（四期收尾修复轮 C2）：不再作权威计数，列保留不 DROP；真实计数以 chat_messages 行数为准
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_user ON chat_sessions(user_id, last_active_at DESC);
CREATE TABLE IF NOT EXISTS chat_messages (
  id UUID PRIMARY KEY, session_id UUID NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user','assistant','tool')),
  content TEXT NOT NULL, tool_calls JSONB,
  tokens_in INT, tokens_out INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- 四期收尾修复轮 C2（纯加性）：同批 created_at 相同的消息按 seq 稳定排序；GENERATED ALWAYS 列绝不出现在任何 INSERT 列表
  seq BIGINT GENERATED ALWAYS AS IDENTITY
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, created_at);
CREATE TABLE IF NOT EXISTS user_memories (
  id UUID PRIMARY KEY, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('fact','preference','observation','recap')),
  content TEXT NOT NULL, content_hash TEXT NOT NULL,
  embedding vector(1024), confidence REAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, content_hash)
);
CREATE INDEX IF NOT EXISTS idx_user_memories_user ON user_memories(user_id);
-- HNSW 逃生门（本期不建：配额上限内暴力扫描 <20ms，被 Neon 网络往返淹没；单用户向量 >5000 再启用）：
-- CREATE INDEX idx_kb_embedding ON kb_items USING hnsw (embedding vector_cosine_ops);
-- HNSW 逃生门（记忆向量同理，单用户 >5000 再启用）：
-- CREATE INDEX idx_user_memories_embedding ON user_memories USING hnsw (embedding vector_cosine_ops);
