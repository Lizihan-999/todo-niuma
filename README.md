# Todo App

一个全栈待办应用，采用 pnpm workspace 管理 `shared` / `backend` / `frontend` 三个包。

## 目录结构

```
├── shared/          # 类型单一来源（@todo/shared，仅类型，无构建产物）
├── backend/         # Express + TypeScript + tsx 后端 API
│   └── data/        # 运行时数据（db.json，首次写入时自动生成）
└── frontend/        # 前端（占位，由后续任务实现）
```

## 环境要求

- Node.js v22+
- pnpm 11.9.0（通过 corepack 调用，无需全局安装）
- Windows PowerShell 不支持 `&&`，命令分隔一律用 `;`

## 启动步骤（PowerShell）

```powershell
# 关闭 corepack 下载确认提示
$env:COREPACK_ENABLE_DOWNLOAD_PROMPT="0"

# 安装全部依赖（根目录执行）
corepack pnpm install

# 仅启动后端（http://localhost:3301）
corepack pnpm dev:backend

# 仅启动前端（占位）
corepack pnpm dev:frontend

# 同时启动前后端
corepack pnpm dev

# 格式化全部代码
corepack pnpm format
```

## 端口

| 服务    | 端口 |
| ------- | ---- |
| backend | 3301 |

可通过环境变量覆盖：`$env:PORT="4000"; corepack pnpm dev:backend`

> 注意：前端开发服务器的 `/api` 代理默认指向 3301。改后端端口后，启动前端时需同步设置代理环境变量，否则前端请求会打到空端口：
>
> ```powershell
> $env:BACKEND_PORT="4000"; corepack pnpm dev:frontend
> ```
>
> 代理端口读取顺序：`BACKEND_PORT` → `PORT` → 默认 `3301`。

## 数据文件

- 位置：`backend/data/db.json`
- 首次写入数据时自动创建，格式为 `{ "tasks": [], "tags": [] }`
- 写入策略：先写 `db.json.tmp` 再原子重命名覆盖，进程内写操作串行化
- 启动时若 `db.json` JSON 解析失败，会自动备份为 `db.json.bak-<时间戳>` 并重建空库；文件存在但不可读（权限/被占用/是目录）时告警并以空库启动；顶层形状合法但个别元素畸形时过滤剔除并告警，保留其余合法数据

## API 概览

- `GET /api/health` → `{ "status": "ok" }`
- `GET|POST /api/tasks`，`PATCH|DELETE /api/tasks/:id`
- `GET|POST /api/tags`，`PATCH|DELETE /api/tags/:id`

任务列表支持查询参数：`tagId`、`completed`（`true`/`false`）、`sortBy`（`dueDate`|`priority`|`createdAt`，默认 `createdAt`）、`order`（`asc`|`desc`，默认 `asc`）。

## 部署说明（Vercel）

本项目采用 **Vercel** 多服务部署，配置见根目录 `vercel.json`。

### 架构

| 服务 | 框架 | 入口 | 说明 |
| --- | --- | --- | --- |
| frontend | Vite | — | SPA 静态资源，托管 `frontend/dist/` |
| backend | Node.js | `src/app.ts` | Serverless Function，`maxDuration: 300`（5 分钟） |

路由规则（`rewrites`）：
- `/api(/.*)?` → backend 服务
- `/(.*)` → frontend 服务（SPA fallback）

### 本地开发

```powershell
# 安装依赖
corepack pnpm install

# 同时启动前后端（并行）
corepack pnpm dev

# 仅后端（http://localhost:3301）
corepack pnpm dev:backend

# 仅前端（Vite dev server，默认 http://localhost:5173）
corepack pnpm dev:frontend
```

### 构建与部署

> **硬门禁：先 migrate 后 deploy**
>
> 每次部署前 **必须** 先执行数据库迁移，确保 schema 与代码同步：
>
> ```powershell
> # 0. 干跑预览（只按顺序打印将要执行的 DDL/DML 清单，绝不连接数据库；可随时安全运行）
> corepack pnpm --filter backend migrate:dry
>
> # 1. 迁移（幂等，可重复执行）——写入门禁：必须显式 MIGRATE_ALLOW_PROD=1 才会连接并写入配置好的库
> #    缺该标志时脚本在建立任何 DB 连接之前就拒绝并 exit(1)（打印目标 host/db 供人工核对，绝不打印凭据）
> $env:MIGRATE_ALLOW_PROD="1"; corepack pnpm --filter backend migrate
>
> # 2. 前端构建
> corepack pnpm --filter @todo/frontend build
>
> # 3. 部署到生产环境
> vercel --prod
> ```
>
> Linux / bash（CI 流水线）等价写法：
>
> ```bash
> # 干跑预览（不连接数据库）
> corepack pnpm --filter backend migrate:dry
> # 迁移（显式授权门禁；置于 deploy 之前）
> MIGRATE_ALLOW_PROD=1 corepack pnpm --filter backend migrate
> ```
>
> **已登记的迁移项**（全部落在 `backend/scripts/init-schema.ts`，逐条独立 tagged template，幂等、可重复执行）：
>
> - 四期：`chat_messages.seq` 补列 —— `ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS seq BIGINT GENERATED ALWAYS AS IDENTITY`（消息稳定排序）。
> - 五期：`tasks.recurrence` 补列 —— `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS recurrence TEXT NOT NULL DEFAULT 'once' CHECK (recurrence IN ('once','daily'))`。
>   内联**匿名** CHECK 使整条语句幂等（PG 对列级 CHECK 默认自动命名为 `tasks_recurrence_check`）；若显式具名就得改走
>   `ALTER TABLE ... ADD CONSTRAINT`（非幂等），重跑撞 42710（约束已存在）→ 被 `db.ts` 的 `withRetry` 白重试 3 次后抛出，
>   init-schema 失败，直接违背「可重复执行」承诺。PG 11+ 给存量表加带 `NOT NULL DEFAULT <常量>` 的列是**元数据操作**
>   （默认值写进 catalog），不重写全表、不长时间持锁。
> - 五期：`task_completions` 新表 —— 每日待办完成历史，一行 = 某任务在某个北京时间日打过一次勾；
>   `PRIMARY KEY (task_id, day)`，对 `tasks(id)` / `users(id)` 双向 FK `ON DELETE CASCADE`。
> - 五期：`idx_task_completions_user_day` 索引 —— `(user_id, day DESC, task_id)`，服务 listTasks / streak 的窗口查询。
>
> 若跳过 migrate 直接部署，新增列（如 `chat_messages.seq`）在生产库缺失，
> 相关端点将产生不可预期的查询错误。后端启动时仅 console.error 告警、不阻断服务，
> 但功能会降级——务必在 CI/CD 流水线中将 migrate 步骤置于 deploy 之前。
>
> **⚠️ 改 schema.sql 必须同批更新脚本期望结构**：`init-schema.ts` 的内容级防漂移守卫**先于 dry-run 与门禁运行**。
> 任何对 `backend/schema.sql` 的表 / 索引 / 关键列（如 `embedding vector(1024)`）改动，都必须在**同一批改动**里同步更新
> 脚本内的 `EXPECTED_TABLES` / `EXPECTED_INDEXES` / `EXPECTED_EMBEDDING_DIM` / `EXPECTED_EMBEDDING_TABLES`，
> 否则守卫检测到内容分叉会 `exit(1)`——连 `migrate:dry` 也会被一并阻断（fail-closed）。

Vercel 会自动识别 `vercel.json` 中的多服务声明，分别构建 frontend（Vite）和 backend（Serverless Function）。

### 迁移干跑（dry-run）、生产写入门禁与回滚

**权威 DDL 源与内容级防漂移守卫**：`backend/schema.sql` 是唯一权威 DDL 源。`init-schema.ts` 在**建立任何 DB 连接之前**解析它，提取表名集合、索引名集合（含每个索引的目标表）与关键列类型不变量（`kb_items.embedding` / `user_memories.embedding` 必须为 `vector(1024)`），与脚本内声明的期望结构逐项比对。任何内容分叉（表 / 索引被改名或增删、索引目标表漂移、关键列类型被改、缺少 `CREATE EXTENSION vector`、`users.last_care_at` 未声明）都会 `exit(1)` 并给出清晰信息——不再仅在数量变化时才报错。实际执行仍是脚本内逐条硬编码的 tagged template（该环境下 `sql.unsafe()` 静默不落库，故不改执行方式）。

**干跑（零 DB 交互）**：`corepack pnpm --filter backend migrate:dry`（等价于 `tsx scripts/init-schema.ts --dry-run`，或设环境变量 `MIGRATE_DRY_RUN=1`）只按顺序打印将要执行的 DDL/DML 清单，随后退出——**不解析连接串、不建立 neon 连接、不执行任何查询或自检 SELECT**，因此对生产库零交互，可随时安全运行以预览迁移内容。

**生产写入门禁（显式 opt-in）**：真实迁移指向配置好的（生产）Neon 库。缺少环境变量 `MIGRATE_ALLOW_PROD=1` 时，脚本在**建立任何 DB 连接之前**就拒绝并 `exit(1)`，并打印目标的非密钥信息（从连接串解析出的 `host` + `db` 名）供人工核对，**绝不打印密码 / 凭据**。采用非交互环境变量而非交互式 confirm，是为了不阻断 CI/CD 自动化：在流水线中把 `MIGRATE_ALLOW_PROD=1` 与 `migrate` 步骤置于 `deploy` 之前即可。连接串解析优先级为 `POSTGRES_URL_NON_POOLING` → `DATABASE_URL_UNPOOLED` → `DATABASE_URL`。

**回滚 / 恢复**：本项目 DDL **全部为加性且幂等**（`CREATE ... IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS`），不提供 down-migration 框架。

- **恢复路径**：迁移中断或怀疑未落库时，直接**重放** `migrate`（仍需 `MIGRATE_ALLOW_PROD=1`）即可——所有语句幂等，重复执行安全。
- **手动回滚**（仅在确需撤销某次加性变更时；务必先备份，并显式授权后手动连库执行）：
    - 撤销新增列：`ALTER TABLE <表> DROP COLUMN IF EXISTS <列>;`（如 `ALTER TABLE tasks DROP COLUMN IF EXISTS recurrence;`）
    - 撤销新增索引：`DROP INDEX IF EXISTS <索引名>;`（如 `DROP INDEX IF EXISTS idx_task_completions_user_day;`）
    - 撤销新增表：`DROP TABLE IF EXISTS <表> CASCADE;`（会级联删除其索引 / 约束，谨慎）
    - 回滚后须同步更新 `schema.sql` 与 `init-schema.ts` 的期望结构，否则内容级守卫会在下次 `migrate` 时 `exit(1)`。

### 环境变量清单

在 Vercel Dashboard 或本地 `backend/.env` 中配置（仅列键名，绝不写值）：

| 变量名 | 用途 |
| --- | --- |
| `POSTGRES_URL_NON_POOLING` | 数据库直连串（优先） |
| `DATABASE_URL_UNPOOLED` | 数据库非池化直连串（回退顺序：`POSTGRES_URL_NON_POOLING` → `DATABASE_URL_UNPOOLED` → `DATABASE_URL`） |
| `DATABASE_URL` | 数据库连接串（兼容回退） |
| `JWT_SECRET` | 用户会话 JWT 签名密钥 |
| `AI_KEY_ENCRYPTION_SECRET` | 用户自带百炼 Key 的加密密钥 |
| `DASHSCOPE_API_KEY` | 共享百炼 Key（需配合 `AI_SHARED_KEY_FALLBACK=on`） |
| `AI_SHARED_KEY_FALLBACK` | 设为 `on` 允许回退到共享 Key |
| `AI_TEXT_MODEL` | 默认文本模型（白名单内） |
| `AI_TEXT_MODELS` | 文本模型白名单（逗号分隔） |
| `AI_VISION_MODEL` | 默认视觉模型 |
| `AI_VISION_MODELS` | 视觉模型白名单 |
| `AI_EMBED_MODEL` | 向量化模型（默认 `text-embedding-v4`） |
| `AI_RERANK_MODEL` | 重排模型（默认 `gte-rerank-v2`） |
| `AGENT_LOOP_MODEL` | Agent 循环中间轮模型（默认取文本白名单最低档） |
| `DASHSCOPE_BASE_URL` | 自定义 API 端点（默认百炼兼容模式） |
| `NEON_AUTH_BASE_URL` | Neon Auth 服务地址 |
| `VITE_NEON_AUTH_URL` | 前端 Neon Auth URL |
| `PORT` | 后端监听端口（默认 3301） |
| `MIGRATE_ALLOW_PROD` | 迁移写入门禁：设为 `1` 才允许 `migrate` 连接并写入配置好的（生产）库。**仅迁移期、deploy 前临时设置，切勿写入 `backend/.env`**（脚本已列为 runtime-only，不从 .env 回灌，防门禁被静默旁路） |
| `MIGRATE_DRY_RUN` | 设为 `1` 等价于 `migrate:dry`（只打印 DDL/DML 预览、不连接数据库）。同为 runtime-only，**切勿写入 `.env`** |

### `maxDuration` 说明

Backend Serverless Function 配置为 `maxDuration: 300`（300 秒 = 5 分钟），这是 Vercel Pro 计划的上限。四期 Agent 循环（多轮工具调用 + SSE 流式输出）可能耗时较长，内部请求级预算为 265s（留 35s 余量给平台开销）。

## 四期逃生门开关

统一入口：`backend/src/flags.ts` 的 `flagOff(name)` 函数，读 `process.env[name] === 'off'`。未设置或其它值均视为开启。

| 开关名 | 设为 `off` 的效果 | 位置 |
| --- | --- | --- |
| `AI_AGENT` | 跳过工具循环，单轮直答 | `agent/loop.ts` |
| `AI_HYBRID` | 回退纯向量搜索（跳过 BM25 混合） | `ai/hybrid.ts` |
| `AI_RERANK` | 跳过重排，保持 RRF 原序 | `ai/rerank.ts` |
| `AI_RAG` | 跳过知识库注入（上下文不含 KB 段） | `ai/knowledge.ts` |
| `AGENT_STREAM` | 关闭 SSE 流式，整段 JSON 返回 | `routes/chat.ts` |
| `AI_CARE` | 跳过主动关怀生成 | `routes/chat.ts` |
| `AI_ASR` | 跳过语音识别（返回 503） | `ai/asr.ts` + `routes/ai.ts` |

额外环境变量（非 flagOff 开关）：

| 变量名 | 说明 |
| --- | --- |
| `AI_RERANK_MODEL` | 切换重排模型，默认 `gte-rerank-v2` |
| `AGENT_LOOP_MODEL` | Agent 循环中间轮模型（必须在白名单内） |

## 五期已知限制（每日待办）

以下均为本期**有意的设计取舍**或既有产品级选择，不是缺陷；登记在此以免后续被误判为回归。

1. **日界以北京时间为准**：服务端「今天」的唯一真相源是 `backend/src/beijing.ts`（固定 UTC+8，无夏令时）。
   非 UTC+8 时区的用户会看到每日任务在**北京零点**重置，而非本地零点。前端逾期红标
   （`frontend/src/composables/useTasks.ts` 的 `todayStr` / `isOverdueTask`）用的是**浏览器本地时区**，
   这是五期之前就存在的既有产品级选择，本期未改。
    > 评审曾建议在 `useTasks.ts` 第 20 行的 `isOverdueTask` 上加一行时区口径注释——已**驳回**：
    > `useTasks.ts` 属本轮禁改线（要求 zero-diff），该口径限制只在本 README 登记。
2. **streak 窗口上限 400 天**：`backend/src/daily.ts` 的 `STREAK_WINDOW_DAYS = 400`。
   连续打卡超过 400 天的用户，streak 显示值封顶在窗口内可计的范围；`task_completions` 历史数据本身
   **完整保留、不删除**，只是不参与计算。PostgresRepo 在 SQL 侧限窗（`day > windowStartDay(today)`），
   JsonRepo（本地逃生门）在派生前对 `doneDates` 套用同一窗口裁剪，两条路径封顶值一致。
3. **每日任务通常无 `dueDate`**：因此天然不进 care 的 `overdue` / `today` 统计，前端也不显示逾期红标
   （`isOverdueTask` 要求 `task.dueDate` 存在）——符合预期，不是漏统计。
4. **组合字段 PATCH 对每日任务非原子**：`PATCH /api/tasks/:id` 同时带 `completed` 与其他字段时，
   先 `repo.setDailyCompletion` 打卡、再 `repo.updateTask` 改字段，两步**独立提交**（决策 3：明确不用
   `sql.transaction`）。若第二步失败，第一步的打卡已生效；客户端重试整个 PATCH 即可自愈
   （打卡走 `ON CONFLICT DO NOTHING`，幂等）。
5. **`listTasks` 用 LEFT JOIN 关联打卡历史**：重度打卡用户（多任务 × 近 400 天历史）存在行放大，
   单任务最多 400 行，受 `STREAK_WINDOW_DAYS = 400` 封顶。该 SQL 与实施计划逐字一致，本期不改。
6. **API 加性变更**（老客户端读不到新键即按原语义工作，无破坏性改动）：
    - 一次性任务：所有 REST 响应新增 `recurrence: 'once'` 键；
    - 每日任务：新增 `recurrence` / `doneToday` / `streak`；
    - `POST /api/tasks` 与 `POST /api/tasks/batch` 的**创建响应不含** `doneToday` / `streak`；
      客户端如需这两个派生字段，POST 后跟一次 `GET /api/tasks`。
7. **Agent 工具契约加性变更**：`list_tasks` 输出新增 `recurrence`（每日任务另带 `streak`）；
   `create_task` 参数新增可选 `recurrence` 枚举 `'once' | 'daily'`（缺省 `once`）。
8. **care 文案与慢路径开销**：文案由「近 7 日有更新的已完成任务」改为「近 7 日已完成任务」，
   统计口径修正为**含今天共 7 个北京日**（`today-6 .. today`，repo 侧每日支路是闭区间 `day >= sinceDay`）；
   care 慢路径 **+1 次 DB 往返**（`repo.countRecentCompletions` 的 UNION 聚合），
   受 `users.last_care_at ≥ 24h` 缓存门保护，绝对 QPS 极低。一次性任务支路的
   `updated_at >= now() - interval '7 days'` 近似保持原样。

## 实施记录：阶段 0 结论

四期阶段 0 验证了 Vercel Serverless Function 上 SSE 流式传输的可行性，结论如下：

1. **`maxDuration: 300`**：backend 函数配置为 300 秒上限（Vercel Pro 计划最大值），内部请求级预算 265s，留给平台冷启动与网络开销。
2. **SSE 透传可用**：通过 `res.flushHeaders()` 立即打通响应头，配合 `X-Accel-Buffering: no` 关闭反向代理缓冲，确保增量帧实时到达客户端。
3. **15s 心跳保活**：每 15 秒发送 `: ping\n\n` SSE 注释帧，防止 Vercel 网关因长时无数据而断开连接。
4. **默认启用 SSE 流式**：`AGENT_STREAM=off` 为逃生门，设为 off 后回退整段 JSON 响应（兼容不支持 SSE 的客户端或调试场景）。

以上结论已在 `backend/src/routes/chat.ts` 中落地实现（见 `flushHeaders()` / `HEARTBEAT_MS = 15_000` / `REQUEST_BUDGET_MS = 265_000`）。
