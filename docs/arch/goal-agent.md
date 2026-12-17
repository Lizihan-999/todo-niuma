# 通用目标规划 Agent：接口、恢复与验收

## 用户流程

聊天页输入目标，选择可选截止日期，点击“规划目标”。模型读取已有任务和相关知识，生成最多 6 个阶段、20 项待办草稿。每项可编辑标题、说明、优先级、可选日期与是否创建。没有明确日期时不强制日期；目标原文中的日期只有能逐字对应完整年月日时才进入草稿，含糊时间由用户在审核时决定。确认后创建任务，卡片持续显示各阶段完成数；关联任务删除后显示缺失，不计入完成。

## API 与数据

- `POST /api/chat/plans`：`{kind:"goal",runId,goal,sessionId?,model?,targetDate?}`。同 ID 同请求返回原状态，不同内容返回 `RUN_ID_CONFLICT`。
- `GET /api/chat/plans[?sessionId=…]`、`GET /api/chat/plans/:runId`：按当前用户读取状态、草稿、批准项与真实进度。
- `POST /api/chat/plans/:runId/decision`：仅 `awaiting_approval` 可批准或拒绝，已批准内容不可改。重复批准返回 `PLAN_ALREADY_DECIDED`。
- `POST /api/chat/plans/:runId/resume`：租约过期或失败后继续，已提交效果按 `(run_id,item_id)` 去重。明确失败等待用户点击重试。
- `POST /api/chat/send` 可带 `clientTurnId`；`GET /api/chat/turns/:clientTurnId` 查询 `running / failed / completed / outcome_unknown` 和已完成结果。

`plan_runs.kind` 为 `goal` 或 `weekly_legacy`，`draft_version=2` 标记新草稿；旧行保留 `draft_version=1` 与原 `week_start`，不改写原检查点。新计划 `week_start` 为空，`target_date` 可为空。阶段 ID 和名称保存在草稿与批准项中；任务仍使用原 `tasks` 模型。

## 迁移与开关

1. 在独立测试库执行 `pnpm --filter backend migrate` 两次，验证 `plan_runs` 加性列和 `chat_turns/chat_tool_effects/chat_step_events` 唯一约束。生产迁移需现有 `MIGRATE_ALLOW_PROD=1` 门禁。
2. 执行 `pnpm --filter backend migrate:plans`，它只在部署迁移时对 `agent_runtime` 调用 `PostgresSaver.setup()`；运行请求不建表。
3. 部署兼容新旧计划与可选聊天回合 ID 的后端。测试环境打开 `AI_GOAL_PLAN=on`；Web 构建使用 `VITE_GOAL_PLAN=on`，小程序构建使用同名开关。确认旧计划仍可查可恢复后，关闭 `AI_WEEK_PLAN` 新建入口。
4. `AI_CHAT_GRAPH=on` 只作用于带 `clientTurnId` 的新客户端；自研 Loop 保留可回退。先用独立库和真实模型检查聊天的工具、用量、SSE 与历史，再扩大开关。

数据库不应以 `REPO_MODE=json` 启用计划或回合写入。检查点用单独 schema；AI Key 每次模型节点重新解析，不入检查点。

## 故障核对

- 页面退出：重新进入后按会话列出计划；无租约时自动尝试恢复意外中断。执行失败只在用户点击“重试剩余步骤”后继续。
- 任务写入后响应或检查点丢失：查询 `plan_task_effects` 与任务真实状态；恢复会跳过已记录项。
- 聊天断流：按 `clientTurnId` 查询结果。`completed` 展示已保存回复，`running` 等待，`outcome_unknown` 停止自动重发并人工核对任务和记忆。
- 任务或记忆工具提交响应丢失：先读 `chat_tool_effects`；效果存在则返回原结果，不可核实时将回合标记未知。
- 跨用户读取计划、回合或会话均返回不存在，不暴露他人的状态或密钥。

## 评测材料

`docs/evals/goal-planning-goals.json` 包含 30 个中文目标，覆盖无期限、明确日期、含糊时间和约束。配置隔离的 `PLAN_TEST_DATABASE_URL`、`PLAN_TEST_DB_CONFIRM=1`、可用的 `DASHSCOPE_API_KEY` 与 `AI_SHARED_KEY_FALLBACK=on` 后运行 `pnpm --filter backend eval:goal`，输出旧周计划和新目标规划的草稿可用率、阶段数、批准后创建数、重复效果数、延迟和模型 token。输出只包含可自动判定的指标；主观计划质量需人工复核。当前没有在 Vercel/Neon 和真实模型完成此评测，因此不填写虚构结果。
