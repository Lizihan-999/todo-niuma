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
> # 1. 迁移（幂等，可重复执行）
> corepack pnpm --filter backend migrate
>
> # 2. 前端构建
> corepack pnpm --filter @todo/frontend build
>
> # 3. 部署到生产环境
> vercel --prod
> ```
>
> 若跳过 migrate 直接部署，新增列（如 `chat_messages.seq`）在生产库缺失，
> 相关端点将产生不可预期的查询错误。后端启动时仅 console.error 告警、不阻断服务，
> 但功能会降级——务必在 CI/CD 流水线中将 migrate 步骤置于 deploy 之前。

Vercel 会自动识别 `vercel.json` 中的多服务声明，分别构建 frontend（Vite）和 backend（Serverless Function）。

### 环境变量清单

在 Vercel Dashboard 或本地 `backend/.env` 中配置（仅列键名，绝不写值）：

| 变量名 | 用途 |
| --- | --- |
| `POSTGRES_URL_NON_POOLING` | 数据库直连串（优先） |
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

## 实施记录：阶段 0 结论

四期阶段 0 验证了 Vercel Serverless Function 上 SSE 流式传输的可行性，结论如下：

1. **`maxDuration: 300`**：backend 函数配置为 300 秒上限（Vercel Pro 计划最大值），内部请求级预算 265s，留给平台冷启动与网络开销。
2. **SSE 透传可用**：通过 `res.flushHeaders()` 立即打通响应头，配合 `X-Accel-Buffering: no` 关闭反向代理缓冲，确保增量帧实时到达客户端。
3. **15s 心跳保活**：每 15 秒发送 `: ping\n\n` SSE 注释帧，防止 Vercel 网关因长时无数据而断开连接。
4. **默认启用 SSE 流式**：`AGENT_STREAM=off` 为逃生门，设为 off 后回退整段 JSON 响应（兼容不支持 SSE 的客户端或调试场景）。

以上结论已在 `backend/src/routes/chat.ts` 中落地实现（见 `flushHeaders()` / `HEARTBEAT_MS = 15_000` / `REQUEST_BUDGET_MS = 265_000`）。
