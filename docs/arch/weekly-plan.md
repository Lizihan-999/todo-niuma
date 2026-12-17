# 可恢复的一周计划

> 这是 `weekly_legacy` 的历史架构和恢复说明。新入口已改为[通用目标规划](goal-agent.md)；旧运行及检查点继续可查、可恢复。

## 入口与职责

旧版聊天页的“生成一周计划”按钮调用 `/api/chat/plans` 接口；当前双端入口已改为“规划目标”，不再新建七天限定计划。旧图路径仍负责读取待办、检索知识、生成草稿、等待人工审核、逐项创建和核对；业务 API 负责鉴权、用户归属、审核校验和执行权。

```mermaid
flowchart LR
  Web[Web 聊天计划卡片] --> API[计划 API]
  API --> Run[(plan_runs)]
  API --> Graph[LangGraph 一周计划图]
  Graph --> CP[(agent_runtime 检查点)]
  Graph --> Tasks[(tasks + plan_task_effects)]
  Graph --> Events[(plan_step_events)]
  Graph --> Model[用户 AI Key / 模型]
```

每个 `runId` 是独立图 `thread_id`。生成后图在审核节点 `interrupt()`；确认时同一 `thread_id` 使用 `Command(resume)`。写入阶段采用 `durability: 'sync'`。检查点可能落后于已经提交的任务，因此每项的固定 `taskId` 与 `(run_id,item_id)` 业务写入记录仍是必需的。任务和记录在同一 PostgreSQL 事务提交；重跑节点会读取记录并跳过已创建项。检查点保存目标、任务摘要、检索片段及草稿，但不保存 AI Key。

## 数据库与发布顺序

1. 先在独立 PostgreSQL 执行 `backend/schema.sql` 对应的 `pnpm --filter backend migrate`；该脚本保留 `MIGRATE_ALLOW_PROD=1` 的现有生产写入门禁。PGlite 契约测试验证重复执行与唯一约束。
2. 给 `migrate:plans` 注入 PostgreSQL 连接串，在部署前执行 `pnpm --filter backend migrate:plans`。它仅创建独立 `agent_runtime` schema 并运行一次 `PostgresSaver.setup()`；非本地地址也要求 `MIGRATE_ALLOW_PROD=1`。运行中的 API 不建表。
3. 后端部署后，在独立测试部署验证 Vercel Node 到 Neon 的 TCP/TLS 连接、进程重启后检查点读取，以及一次真实模型的生成、确认和创建。新入口的开关与顺序见[通用目标规划](goal-agent.md)；`AI_WEEK_PLAN` 只用于需要临时开放旧版新建入口的回退场景。

当前本机验证使用 WSL 内的独立 PostgreSQL，未连接生产 Neon。实际 Vercel 到 Neon 的部署环境验证仍是上线门槛。

## 恢复与故障处理

- `generating` / `executing` 且执行权仍有效：查询状态并等待，重复请求返回 `RUN_IN_PROGRESS`。
- 页面关闭或服务中断：执行权过期后，Web 再打开计划会调用 `resume`。图从持久检查点继续；已经写入的任务由业务记录识别。
- 执行错误：记录 `failed`、错误码和逐项结果，停止自动重试。用户核对后点击“重试剩余步骤”。批准内容不可再变更。
- 请求响应丢失：创建请求复用同一 `runId`，同内容读取旧运行；不同内容返回 `RUN_ID_CONFLICT`。审核请求若已生效，再次提交返回 `PLAN_ALREADY_DECIDED`，客户端通过 GET 核对结果。
- 会话删除：业务运行保留在用户账号下，`session_id` 置空，已完成任务不会删除。

`plan_step_events` 记录节点、耗时、模型 token 与错误码；不记录密钥。运行状态查询只允许所属用户。新双端入口和普通聊天的当前状态见[Agent 架构](agent-platform-target.md)。

## 验收现状

本机已验证 PostgreSQL 检查点在不同 Node 进程间可读取、检查点迁移重复执行、PGlite 业务迁移及唯一约束、响应丢失后重试不重复建任务、执行权过期后恢复和跨用户隔离。Web 的审核编辑、选择和刷新恢复已通过浏览器模拟接口测试。真实模型冒烟脚本为 `pnpm --filter backend smoke:plans`，仅接受显式隔离测试库；目前配置的 Key 被上游以 `PERMISSION_DENIED / Free quota exhausted` 拒绝，须在额度可用后重跑。Vercel 测试部署尚待验收。
