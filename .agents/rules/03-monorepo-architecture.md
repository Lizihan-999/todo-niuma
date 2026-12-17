---
trigger: glob
globs: "**/backend/src/**, **/frontend/src/**, **/packages/**, **/shared/**"
description: "Enforces todo-app 5-package layering, dependency-cruiser boundaries, transactional idempotency invariants, enterprise tenant/ACL isolation, and dual-client api-core purity."
---

# Monorepo Architecture, Idempotency & Multi-Tenant Invariants

触及 `backend/src/`、`frontend/src/`、`packages/` 或 `shared/` 源码时，必须遵守以下架构不变量：

1. **单向分层依赖（`.dependency-cruiser.cjs` & `knip.jsonc`）**：
   - `shared` 为纯类型单一来源（无构建产物、无运行时副作用）；
   - `packages/api-core` 仅承载 Web 与微信小程序共享的纯契约、DTO 与平台无关的协议解析，**严禁引入浏览器专属 DOM / `window` / Node 专属模块**破坏小程序编译；
   - `backend/src/db`、`repo*` 与 `agent-runtime` **严禁反向依赖** `routes`、`chat` 或 `plans` 应用层（变更后须可通过 `pnpm arch:circular` 与 `pnpm arch:knip`）。
2. **Agent 事务幂等与崩溃恢复不变量**：
   - 普通聊天回合通过 `(user_id, client_turn_id)` 在 `chat_turns` 去重；工具写副作用（`chat_tool_effects`）与任务/记忆变更必须在**同一 PostgreSQL 事务**提交；结果超过阈值无法核实时返回 `TURN_OUTCOME_UNKNOWN`，**前端与运行时严禁对 `outcome_unknown` 自动盲目重放写操作**；
   - 目标规划批准后逐项固定任务 ID，`plan_task_effects` 与任务同事务落盘；检查点允许落后于业务效果表，恢复（`resume`）一律以业务效果表为准，同时保持 `weekly_legacy` 旧检查点向后兼容；
   - 用户 AI Key 每次在模型节点动态解析，**严禁写入 LangGraph 检查点或日志**。
3. **多租户与企业级 ACL / OBO 安全边界**：
   - 所有按 ID 读取、更新、删除、恢复计划/回合/知识库/记忆的仓储查询，**必须在 SQL/过滤条件中显式绑定当前认证 `userId`（及租户/部门作用域）**，严防 IDOR 跨用户越权（越权访问统一按不存在处理，不泄露他人状态）；
   - RAG 知识检索必须在召回阶段执行**前置权限裁剪（Pre-filtering ACL）**，禁止先跨权限召回再交由 Prompt 过滤；工具调用遵循最小权限委托（On-Behalf-Of 当前用户身份）。
4. **平滑迁移与灰度开关**：
   - 数据库演进必须遵循“先加性兼容迁移（先跑 `migrate:dry` 静态核验）→ 再部署兼容代码 → 最后按 `AI_GOAL_PLAN` / `VITE_GOAL_PLAN` / `AI_CHAT_GRAPH` 灰度切流”，始终保留旧路径开关回退能力。
