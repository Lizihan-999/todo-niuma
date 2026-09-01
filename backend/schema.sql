CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY, username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  display_name TEXT, motto TEXT, avatar TEXT, dashscope_key_enc TEXT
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
  due_date TEXT,
  tag_ids UUID[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id);
CREATE INDEX IF NOT EXISTS idx_tags_user  ON tags(user_id);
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
-- HNSW 逃生门（本期不建：配额上限内暴力扫描 <20ms，被 Neon 网络往返淹没；单用户向量 >5000 再启用）：
-- CREATE INDEX idx_kb_embedding ON kb_items USING hnsw (embedding vector_cosine_ops);
