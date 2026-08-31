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

## 部署说明

- 前端构建产物在 `frontend/dist/`，属于纯静态托管：生产环境需用反向代理（如 Nginx / Caddy）把 `/api` 前缀的请求转发到后端服务，否则接口请求会 404。
- 后端以 Node 运行 `tsx` 入口（本地开发模式 `corepack pnpm dev:backend`，带热重载）；生产环境建议用 pm2 / systemd 等进程管理器常驻，并在反向代理中把 `/api` 指到后端监听端口。
