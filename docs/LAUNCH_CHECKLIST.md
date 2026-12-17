# 牛马待办 — 生产上线验收与运维手册

> 更新时间：2026-12-16  
> 本文档区分 **本机离线/隔离环境已验证项** 与 **需用户凭据的真实环境上线前验收项**；不虚构未执行的真实云端/付费模型测试结果。

---

## 一、本机离线 / 隔离环境已验证项

1. **全量工作区测试与类型检查**
   - `corepack pnpm test`：后端与前端全量单测通过（仅 4 个标注需真实外置 PostgreSQL 的集成用例按契约跳过）。
   - `corepack pnpm typecheck`：5 个工作区（`shared`、`backend`、`api-core`、`frontend`、`miniprogram`）零报错。
   - `corepack pnpm arch:circular`：零循环依赖违规。
   - `corepack pnpm --filter @todo/frontend build` & `corepack pnpm build:mp`：Web 与微信小程序产物均构建成功。
   - `frontend/src/composables/useTasks.ts`：保持零改动。

2. **数据库契约与备份恢复演练**
   - `backend/schema.sql`、`backend/scripts/init-schema.ts`、`backend/src/db/schema.ts` 已幂等新增 `ai_usage_ledger`、`user_feedback`、`task_execution_logs` 与 3 个索引；`ALTER TABLE plan_runs ...;` 语句数量严格保持 4 条。
   - `corepack pnpm --filter backend migrate:dry`：46 个 DDL/DML 迁移步骤零错误完成。
   - `corepack pnpm --filter backend drill:backup`：在隔离 PGlite 库上完成 JSON 逻辑备份 -> SHA-256 校验 -> 空库恢复 -> checksum 比对验证（`backup-restore-ok`）。
   - 提供 `docker-compose.staging.yml` 独立预发布 PostgreSQL + pgvector 编排。

3. **P0 开关拆解、费用控制、可观测与合规**
   - **三级计划开关**（`backend/src/plans/routes.ts`）：拆分为 `AI_PLAN_CREATE` / `AI_GOAL_PLAN` / `AI_WEEK_PLAN`（创建）、`AI_PLAN_EXECUTE`（确认/恢复执行）、`AI_PLAN_QUERY`（历史查询）。出现故障时可单独设 `AI_PLAN_CREATE=off` 暂停新计划而不影响历史查询与存量执行。
   - **媒体与扩展开关**：`AI_IMAGE_PARSE`、`KB_UPLOAD`、`AI_SKILLS`、`AI_MCP` 默认可按需开启/关闭。
   - **费用与工具限流**（`backend/src/ai/quota.ts`、`agent/loop.ts`）：
     - 共享钥匙默认每日对话上限 20 次（`AI_DAILY_CHAT_LIMIT`）、规划上限 5 次（`AI_DAILY_PLAN_LIMIT`）、单轮工具调用上限 6 次（`AI_MAX_TOOL_CALLS_PER_TURN`）；
     - 用户日预算（默认 ¥2）、平台日预算（默认 ¥50）、平台月预算（默认 ¥300）达到上限即熔断新增付费 AI 调用，保留普通待办与历史功能。
   - **可观测与告警**：HTTP 滑动窗口延迟/5xx 统计 + `GET /api/health/metrics`（支持 `METRICS_BEARER_TOKEN` 鉴权）+ 冷却保护的 Webhook 告警（`ALERT_WEBHOOK_URL`）+ `corepack pnpm --filter backend ops:report` 日报脚本。
   - **账号合规与隐私**（`backend/src/routes/profile.ts`、`wx-auth.ts`、`privacy.ts`、`middleware/content-security.ts`）：
     - 补齐 `GET /api/profile/export`（个人数据导出 JSON）、`POST/GET /api/profile/feedback`（用户反馈）、`POST /api/auth/wx/unbind`（微信解绑）、`DELETE /api/profile/account`（账号注销与 `agent_runtime` 清理）、`GET /api/profile/ai-usage`（个人 AI 配额统计）；
     - `CONTENT_SECURITY_FAIL_MODE=open|closed` 可按风险等级切换；
     - `/privacy` 页面已更新至 2026 年 12 月版本并明确 AI 生成内容标识。

4. **100 题目标规划评测集**
   - `docs/evals/goal-planning-goals.json` 已升级至 100 题（8 大类别），显式将 `work-05`（2026-10-15）与 `constraint-03`（2026-11-01）标记为 `dateBoundary: "expired"` 过期边界用例；
   - `backend/scripts/eval-goal-agent.ts` 已拆分 `createdTaskCount` 与 `userCompletedTaskCount`，支持已有任务冲突注入、部分批准/修改后批准/拒绝、中断恢复与失败注入；
   - `corepack pnpm --filter backend eval:goal -- --offline` 通过：100 题结构化有效率 100%、启发式可执行率 99%、未批准创建 0 次、重复副作用 0 次、日期违规 0 次。

5. **Agent 架构与 P1 执行助手升级**
   - **时序 + 情景记忆引擎**（`backend/src/ai/memory-engine.ts`）：时间衰减权重 + 对话/计划情景记忆抽取、`recallPlannerMemories` 注入规划图、`delete_memory` 工具。
   - **渐进式披露 Skills 系统**（`backend/src/agent/skills.ts`）：`goal-breakdown`、`daily-triage`、`retrospective-coach`、`blocker-diagnosis` 四个按需激活技能，暴露 `activate_skill` 工具与 `GET /api/ai/skills`。
   - **标准 MCP 服务与外部桥接**（`backend/src/mcp/server.ts`、`backend/scripts/mcp-server.ts`、`backend/src/agent/mcp-bridge.ts`）：提供 `POST /api/mcp` HTTP JSON-RPC 2.0 与 `mcp:stdio` CLI，暴露任务/目标/每日聚焦/阻碍复盘 MCP 工具。
   - **P1 AI 目标执行助手**（`backend/src/execution-assistant.ts`）：今日最重要的 3 件事（`POST /api/ai/today-focus`）、未完成原因记录（`POST /api/tasks/:id/blocker`）、周度复盘（`POST /api/ai/weekly-review`）、计划偏差诊断与动态重排（`GET /api/chat/plans/:runId/diagnosis`、`POST /api/chat/plans/:runId/replan`）。

---

## 二、需用户凭据的真实环境上线前验证清单

> 以下步骤需使用真实 Neon PostgreSQL、真实 DashScope / OpenAI API Key 及微信小程序正式主体完成。

### 1. 预发布数据库与幂等迁移
```powershell
# 启动独立本地 Staging PG 演练，或配置独立 Staging Neon URL
docker compose -f docker-compose.staging.yml up -d

# 在仅配置 Staging DB 的环境中执行两阶段迁移（注意切勿直连生产库）
$env:DATABASE_URL="postgres://..."
$env:MIGRATE_ALLOW_PROD="1"
corepack pnpm --filter backend migrate
corepack pnpm --filter backend migrate:plans
# 重复执行一次验证幂等性，不破坏旧一周计划与 checkpoint 数据
corepack pnpm --filter backend migrate
corepack pnpm --filter backend test:postgres
```

### 2. 真实大模型 100 题评测（产生真实 Token 费用）
```powershell
$env:DATABASE_URL="postgres://..." # 建议指向 Staging / 评测专用库
$env:DASHSCOPE_API_KEY="sk-..."
corepack pnpm --filter backend eval:goal -- --live --send
```
验收放行目标：结构化草稿有效率 >= 98%，人工抽检计划可用率 >= 85%，未经批准创建任务 0 次，重试重复创建 0 次，明确日期约束违反 0 次，目标规划 P95 <= 15 秒。

### 3. 生产环境变量核对与预检
```powershell
corepack pnpm --filter backend preflight
```
确认以下关键环境变量已在 Vercel / 服务器配置：
- `JWT_SECRET`（强随机密钥）、`AI_KEY_ENCRYPTION_SECRET`（32 字节密钥）
- `AI_PLAN_CREATE=on`、`AI_PLAN_EXECUTE=on`、`AI_PLAN_QUERY=on`、`AI_GOAL_PLAN=on`、`AI_WEEK_PLAN=on`
- `CONTENT_SECURITY_FAIL_MODE=closed`（上线公开版建议开启）
- `AI_SHARED_KEY_FALLBACK=on` 时务必设置 `AI_DAILY_CHAT_LIMIT=20`、`AI_DAILY_PLAN_LIMIT=5`、`AI_USER_DAILY_BUDGET_FEN=200`、`AI_PLATFORM_MONTHLY_BUDGET_FEN=30000`
- `METRICS_BEARER_TOKEN` 与 `ALERT_WEBHOOK_URL`
- 如首轮暂不开放图片/文档上传，可先设 `AI_IMAGE_PARSE=off`、`KB_UPLOAD=off`

### 4. 上线前后验收
- [ ] 部署环境 SSE `/api/chat` 流式输出、断线恢复与目标计划 `approve` / `resume` 真机实测通过。
- [ ] Web 端与微信小程序端验证：数据导出、意见反馈、账号注销与重新注册均成功。
- [ ] 小程序主体类目、ICP 备案、`wx.request` 合法域名及微信官方《用户隐私保护指引》已在微信公众平台提交审核。

---

## 三、R1–R5 架构升级、多轮反驳收敛与五组消融实验验收记录

### 1. 五阶段云/端协同 RAG 架构（R1）
- **意图路由与门控**（`backend/src/ai/rag-router.ts`）：子句级负向守护，纯寒暄/纯单步 CRUD 在确定无隐含政策/记忆依赖时直接跳过检索；混合语句与 `rank`/`parse_text`/`plan` 模式保持强制放行。
- **语义改写与混合检索**（`backend/src/ai/local-retrieval.ts`、`backend/src/ai/hybrid.ts`）：本地精准 Char N-gram TF-IDF/BM25 与 RRF 融合；DashScope `text-embedding-v4` 对接有界 LRU 量化缓存（`int8` 4× 压缩 + `binary` Hamming 初筛，上限 `2048` 项），离线降级时置 `vecLiteral=null` 避免与已有 1024 维 `pgvector` 空间错配。
- **双层重排**（`backend/src/ai/rerank.ts`）：离线默认 `localRerank`，显式配置 `AI_RAG_MODE=live` 或 `AI_LIVE_EMBED=on` 时启用 DashScope `gte-rerank-v2` 并在缺 Key 时严格抛 `402 AI_KEY_REQUIRED`。
- **RAG 基线与 Holdout 评测**：`corepack pnpm --filter backend exec tsx scripts/eval-rag.ts --offline`（Recall@4 `20/20`，误命中 `0/2`）与 `--holdout --offline`（Recall@4 `10/10`，误命中 `0/2`，`apiCalls: 0`）。

### 2. 四分区低“记忆税”自适应上下文工程（R2）
- **分区治理**：`P1` 数据库真实执行状态（tasks / `plan_runs`）与 `P2` 实体级 `topic_key`（按星期/过敏原/主题分槽 + 北京时间 `+08:00` TTL 修复周日跨周偏移）严格优先且经统一原子 CTE（`MemoryRepo` + `ChatToolEffects`）覆盖更新，不再因 `UNIQUE(user_id, content_hash)` 死锁。
- **轨迹反馈与预算控制**（`backend/src/ai/trajectory-feedback.ts`、`backend/src/ai/context-budget.ts`）：分离 rejected 与同 `kind` 大样本修改率，排除已解决阻塞任务，注入 `P3` 下次规划建议。
- **Skills 与加固型 MCP**（`backend/skills/*/SKILL.md`、`backend/src/agent/{skills,mcp-bridge}.ts`、`backend/src/mcp/server.ts`）：6 个渐进式披露 Skill + 断路器级联保护 MCP Bridge + 跨用户隔离与只读保护的 MCP 工具/资源（含 `todo_weekly_review` `saveMemory` 强制拦截）。

### 3. 五组消融实验（A/B/C/D/E，60 场景）与全业务流程模拟（R1–R3, R5）
- 运行 `corepack pnpm --filter backend exec tsx scripts/eval-ablation.ts --offline`（60 个分层场景、`paidApiCalls: 0`）：
  - **E 组（自适应 P1/P2/P3 + Query-First P4）**：任务成功率 `96.67%`（S3 原文长尾证据 `100%` vs D 组 `0%`）、个性化准确率 `96.67%`、关键约束违反率 `0%`、过期记忆误用率 `0%`、S4 闲聊/CRUD Token 相比 B 组下降 >32%（`762` vs `1130`）。
- 全业务流程模拟：`corepack pnpm --filter backend exec tsx scripts/sim-business-flow.ts` 与 `backend/tests/business-flow-sim.test.ts` 端到端跑通多轮交互、冲突覆盖、PG PGlite `PlanService.resume()` 断点恢复与 MCP 隔离校验。
- 多轮反驳收敛记录见 [architecture-debates/](file:///D:/todo-app/docs/architecture-debates/01_rag_pipeline_debate.md)（`01`～`04`）。

