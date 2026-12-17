# Agent 架构与迁移状态

项目继续使用五个 TypeScript 工作区。普通聊天保留 `runAgent()` 作为回退与评测基线；传入 `clientTurnId` 且后端开启 `AI_CHAT_GRAPH=on` 时，使用 LangGraph JS 聊天图。通用目标规划与旧一周计划共用一个带版本的 LangGraph 图，旧检查点缺少 `kind` 时按 `weekly_legacy` 路径恢复。

```mermaid
flowchart LR
  Web[Web / 小程序] --> API[Express 路由]
  API --> Chat[ChatService]
  API --> Plan[PlanService]
  Chat --> ChatGraph[LangGraph 聊天图]
  Chat --> Loop[旧 runAgent 回退]
  Plan --> PlanGraph[LangGraph 规划图]
  ChatGraph --> Runtime[回合 / 效果 / 步骤记录]
  Loop --> Runtime
  PlanGraph --> PlanEffects[计划租约 / 逐项效果]
  ChatGraph --> Checkpoint[(agent_runtime 检查点)]
  PlanGraph --> Checkpoint
  Runtime --> PostgreSQL[(PostgreSQL)]
  PlanEffects --> PostgreSQL
```

`backend/src/agent-runtime` 定义共享工具效果协议，`backend/src/db/pg-pool.ts` 提供事务连接池。`chat_turns` 以 `(user_id,client_turn_id)` 去重；`chat_tool_effects` 与任务或记忆在同一事务提交。执行中的重复请求返回 `TURN_IN_PROGRESS`，超过六分钟无法核实的回合返回 `TURN_OUTCOME_UNKNOWN`，并通过 `GET /api/chat/turns/:clientTurnId` 核对。未知结果不会自动重跑。无 ID 的旧客户端继续走原聊天路径，不享受跨请求幂等。

聊天图节点顺序为上下文、模型、工具、记忆补偿、持久化。模型调用每次重新解析用户 AI Key；图状态只保存消息、轮次、工具调用、用量和回复。持久化节点把工具轨迹、最终回复、用量与回合完成状态在同一事务提交。SSE/JSON 帧和会话历史字段保持原接口。普通聊天暂不提供写操作中断后的自动继续执行：结果未知时需要查询回合与业务记录，由用户核对。

目标规划图节点顺序为读取任务、检索知识、生成阶段草稿、人工审核、逐项创建、核对。审核前不写任务。批准后每项固定任务 ID，`plan_task_effects` 与任务同事务写入；检查点可落后于业务效果，恢复时以效果表为准。阶段进度由关联任务的真实状态计算，已删除任务显示为缺失。

| 层 | 主要职责 |
| --- | --- |
| `routes` | 入参、身份、HTTP/SSE 与错误映射 |
| `chat` / `plans` | 应用流程、LangGraph 图与恢复入口 |
| `agent` | 旧 Loop、工具注册表、读写调度与预算 |
| `agent-runtime` | 共享回合效果类型、事务写入与运行规则 |
| `ai` | 模型、embedding、检索与 RAG 上下文 |
| `repo*` / `db` | 业务仓储、连接与表定义 |

`.dependency-cruiser.cjs` 约束仓储和运行时不反向依赖应用或路由。`api-core` 只共享纯契约；Web 与小程序各自管理网络、存储和页面状态。

部署顺序：业务表加性迁移 `migrate` → 检查点迁移 `migrate:plans` → 后端兼容版本 → `AI_GOAL_PLAN=on` 与 `VITE_GOAL_PLAN=on` 开放双端 → `AI_CHAT_GRAPH=on` 小流量切换。旧计划新建开关 `AI_WEEK_PLAN` 在迁移完成后关闭，旧数据查询和恢复仍通过目标规划路由开放。

本机独立 PostgreSQL 已通过旧计划恢复、目标阶段进度、回合去重、事务写入、模拟提交响应丢失和聊天图检查点测试；PGlite 已通过重复迁移与唯一约束。Web 浏览器模拟接口测试通过。真实模型的 30 个中文目标对照评测、Vercel/Neon 冒烟与线上开关扩大仍需要可用 AI Key 和测试部署，不能以离线测试代替这些结果。

详见 [目标规划与恢复操作](goal-agent.md) 和 [旧一周计划记录](weekly-plan.md)。
