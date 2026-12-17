---
name: release-review
description: >-
  Use this skill before cutting a release, toggling feature flags (AI_GOAL_PLAN, VITE_GOAL_PLAN, AI_CHAT_GRAPH),
  or preparing database migrations (/release-review). Executes a 4-domain parallel READ_ONLY pre-release audit
  plus independent-reviewer GO / CONDITIONAL-GO / NO-GO gatekeeping without touching secrets or deploying.
---

# Pre-Release Multi-Gate Review (`release-review`)

对照仓库既有 [LAUNCH_CHECKLIST.md](../../../docs/LAUNCH_CHECKLIST.md) 与 [agent-platform-target.md](../../../docs/arch/agent-platform-target.md)，在不接触 `.env*`/生产数据、不执行任何部署命令的前提下完成上线门禁审查。

## 执行步骤

1. **生成只读机器门禁凭据**：
   先运行 `node .agents/hooks/ro_inspect.mjs verify-gate full`（或 `quick`）及 `node .agents/hooks/ro_inspect.mjs git-diff`，提取 `receipt_sha256` 与未提交改动清单。
2. **四维并行只读审计 + 终审汇总**：
   通过 `run_workflow` 执行 [release_review_workflow.py](./scripts/release_review_workflow.py)（或并行 `invoke_subagent`）：
   - **`chief-architect`**：核查发布顺序（`migrate` → `migrate:plans` → 兼容版后端 → 双端 `AI_GOAL_PLAN`/`VITE_GOAL_PLAN` → `AI_CHAT_GRAPH` 小流量）与分层架构红线；
   - **`backend-engineer`（只读）**：核查加性 Schema 向后兼容、租户/`userId` IDOR 防护、RBAC/DLP 脱敏、OTel 追踪与一键开关回退能力；
   - **`frontend-engineer`（只读）**：核查 Web 与微信小程序双端开关同步、`api-core` 纯净度及 `outcome_unknown` / `awaiting_approval` 异常态兜底；
   - **`eval-engineer`（只读）**：严格区分“已完成离线/本地隔离验证项”与“尚未跑过的真实模型 / 真实环境冒烟盲区”，拒绝以离线测试冒充线上实测。
3. **独立守门人签发发版裁决（`independent-reviewer`）**：
   输出《发版门禁裁决书》：
   - 裁决：`GO` / `CONDITIONAL-GO` / `NO-GO`
   - 阻塞项清单（任何未闭合 `P0/P1` 一律判 `NO-GO`）
   - 灰度放量检查点与紧急回滚预案。
