---
name: feature-development
description: >-
  Use this skill when planning and delivering non-trivial product features, multi-agent capabilities,
  enterprise RBAC/ACL upgrades, or cross-package refactors (/feature-development). Enforces the 8-stage
  gated lifecycle with user approval, transcript-lineage write leases, and non-implementer Stage-7 verification.
---

# Gated 8-Stage Feature Development (`feature-development`)

严格执行重要功能研发的 8 阶段受控闭环，确保读写分离、用户确认后才解锁写租约、实现者与终审者物理隔离。

## 8 阶段标准规程

1. **阶段 1 — 需求确认（只读）**：
   - 按需委派 `product-manager` 梳理双端（Web + 小程序）用户旅程、HITL 确认点、`outcome_unknown`/失败降级状态与 `Given-When-Then` 验收标准；
   - 若存在关键业务歧义，主控先向用户提问确认，禁止带着猜测往下跑。
2. **阶段 2 — 独立分析（全只读并行）**：
   - 先查阅 `docs/lab/INDEX.md` 按需读取强相关历史 ADR/实验/失败记录；
   - 按任务关联度动态挑选 `2–4` 名专家并行独立分析（L3 高复杂度任务可调用 `/squad-debrief-distill` 启动正交三视角小队），互不共享中间草稿。
3. **阶段 3 — 技术讨论（只读仲裁）**：
   - 主控对齐各专家报告中的接口边界、上下文预算、幂等键与权限过滤冲突；
   - 存在分歧或涉及拓扑选型时，委派 `chief-architect` 出具裁决。
4. **阶段 4 — 方案设计（只读）**：
   - 汇总产出《实施方案清单》：精确的拟修改文件白名单（`allowedPaths`）、数据库/检查点向后兼容性、特性开关与回滚路径、测试/评测计划（注意：业务源码租约与测试/评测集租约必须分阶段独立申请，严禁混入同一租约）。
5. **阶段 5 — 用户确认（硬门禁）**：
   - 向用户展示方案与拟授权修改路径，**必须等待用户明确批准后方可进入阶段 6**。
6. **阶段 6 — 受控开发（血缘写租约）**：
   - 主控通过 `write_file` 写入 `.agents/.write_lease.json`（触发客户端 `force_ask` 由用户放行），绑定 `issuerConversationId`、`issuerTranscriptPath`、`ownerAgent`、`expiresAt`（≤ 30 分钟）、`allowedPaths` 与 `deniedPaths`；
   - 通过 `invoke_subagent(TypeName=ownerAgent)` 委派对应开发专家完成最小外科手术式修改；
   - 子会话完成后立即将 `.agents/.write_lease.json` 重置为 `{"mode": "READ_ONLY"}`（如需补充独立单测，另行签发仅允许 `tests/` 的评测/测试租约）。
7. **阶段 7 — 独立验证（防自审铁律）**：
   - 运行 `node .agents/hooks/ro_inspect.mjs verify-gate full` 生成带 `receipt_sha256` 的真实 `git status/diff`、类型检查、分层检查与无密钥隔离测试凭据；
   - 涉及 AI/Memory/RAG 策略改动时，委派 `eval-engineer` 审计离线/消融指标；
   - **强制委派 `independent-reviewer`** 核验凭据与源码，出具 `APPROVED` / `REJECTED` 裁决；若为 `REJECTED`，必须退回阶段 6 修复并重新过审。
8. **阶段 8 — 汇总交付与经验入册**：
   - 向用户交付变更摘要、`verify-gate` 凭据哈希与残余风险；
   - 按需沉淀 `ADR` / `EXP` / `FAIL` 文档，并对经 Stage 7 `APPROVED` 的经验提名通过 `node .agents/hooks/playbook_commit.mjs` 写入对应专家 Playbook。
