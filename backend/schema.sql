-- pgvector 扩展：embedding vector(1024) 列类型依赖，必须先于任何建表；幂等。
-- CREATE EXTENSION 既非表也非索引，不影响表 / 索引的防漂移计数与集合比对。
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
  usage_details JSONB,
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
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('hard','normal','low')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','expired')),
  topic_key TEXT,
  expires_at TIMESTAMPTZ,
  supersedes_id UUID,
  source TEXT NOT NULL DEFAULT 'agent' CHECK (source IN ('user_explicit','agent','blocker_feedback','plan_edit')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, content_hash)
);
CREATE INDEX IF NOT EXISTS idx_user_memories_user ON user_memories(user_id);
-- 可恢复的一周计划：业务状态与 LangGraph 检查点分别保存。
CREATE TABLE IF NOT EXISTS plan_runs (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id UUID REFERENCES chat_sessions(id) ON DELETE SET NULL,
  request_hash TEXT NOT NULL,
  goal TEXT NOT NULL,
  model TEXT NOT NULL,
  week_start TEXT,
  kind TEXT NOT NULL DEFAULT 'weekly_legacy' CHECK (kind IN ('goal','weekly_legacy')),
  target_date TEXT,
  draft_version INT NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('generating','awaiting_approval','executing','failed','completed','rejected')),
  draft JSONB,
  approved JSONB,
  lease_token UUID,
  lease_expires_at TIMESTAMPTZ,
  error_code TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE plan_runs ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'weekly_legacy' CHECK (kind IN ('goal','weekly_legacy'));
ALTER TABLE plan_runs ADD COLUMN IF NOT EXISTS target_date TEXT;
ALTER TABLE plan_runs ADD COLUMN IF NOT EXISTS draft_version INT NOT NULL DEFAULT 1;
ALTER TABLE plan_runs ALTER COLUMN week_start DROP NOT NULL;
CREATE INDEX IF NOT EXISTS idx_plan_runs_user_session ON plan_runs(user_id, session_id, created_at DESC);
CREATE TABLE IF NOT EXISTS plan_task_effects (
  run_id UUID NOT NULL REFERENCES plan_runs(id) ON DELETE CASCADE,
  item_id UUID NOT NULL,
  task_id UUID NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, item_id)
);
CREATE TABLE IF NOT EXISTS plan_step_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES plan_runs(id) ON DELETE CASCADE,
  step TEXT NOT NULL,
  status TEXT NOT NULL,
  duration_ms INT NOT NULL DEFAULT 0,
  model TEXT,
  tokens_in INT,
  tokens_out INT,
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_plan_step_events_run ON plan_step_events(run_id, created_at);
CREATE TABLE IF NOT EXISTS chat_turns (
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
);
CREATE INDEX IF NOT EXISTS idx_chat_turns_session ON chat_turns(user_id, session_id, created_at DESC);
CREATE TABLE IF NOT EXISTS chat_tool_effects (
  run_id UUID NOT NULL REFERENCES chat_turns(id) ON DELETE CASCADE,
  tool_call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  resource_id UUID NOT NULL,
  result JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, tool_call_id)
);
CREATE TABLE IF NOT EXISTS chat_step_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES chat_turns(id) ON DELETE CASCADE,
  step TEXT NOT NULL,
  status TEXT NOT NULL,
  duration_ms INT NOT NULL DEFAULT 0,
  model TEXT,
  tokens_in INT,
  tokens_out INT,
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_chat_step_events_run ON chat_step_events(run_id, created_at);
-- 上线生产能力：全链路 AI 调用与成本账本 / 用户反馈 / 任务阻塞执行日志（纯加性表）
CREATE TABLE IF NOT EXISTS ai_usage_ledger (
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
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_user_day ON ai_usage_ledger(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS user_feedback (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('bug','ai_quality','feature','privacy','other')),
  content TEXT NOT NULL,
  context_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_user_feedback_user ON user_feedback(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS task_execution_logs (
  id UUID PRIMARY KEY,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason_code TEXT NOT NULL CHECK (reason_code IN ('too_big','blocked','time_conflict','low_energy','unclear','other')),
  note TEXT,
  day TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_task_exec_logs_user_day ON task_execution_logs(user_id, day DESC);
-- HNSW 逃生门（本期不建：配额上限内暴力扫描 <20ms，被 Neon 网络往返淹没；单用户向量 >5000 再启用）：
-- CREATE INDEX idx_kb_embedding ON kb_items USING hnsw (embedding vector_cosine_ops);
-- HNSW 逃生门（记忆向量同理，单用户 >5000 再启用）：
-- CREATE INDEX idx_user_memories_embedding ON user_memories USING hnsw (embedding vector_cosine_ops);
