---
name: ai-review
description: >-
  Use this skill when the user asks for an AI engineering code review, architecture audit, PR/diff inspection,
  security/idempotency review, or invokes /ai-review. Dynamically routes domain specialists in READ_ONLY mode
  followed by mandatory independent-reviewer gatekeeping.
---

# AI Engineering Deep Review (`ai-review`)

对指定代码变更、模块设计或 PR Diff 执行多视角只读技术审查，并强制由 `independent-reviewer` 出具分级终审裁决。

## 执行步骤

1. **独立获取变更事实（禁止轻信口头摘要）**：
   运行只读检视探针确认真实改动范围：
   `node .agents/hooks/ro_inspect.mjs git-diff`
2. **按变更域动态选择 1–3 名专项审查专家（不激活无关专家）**：
   - 触及跨包契约、`.dependency-cruiser.cjs` 分层或 Multi-Agent 拓扑 → `chief-architect`
   - 触及 `backend/src/{agent,agent-runtime,chat,plans}` → `agent-engineer`
   - 触及 `backend/src/ai/{memory*,context-budget*,trajectory*}` 或 `summarizer` → `memory-engineer`
   - 触及 `backend/src/ai/{hybrid,local-retrieval,rag*,rerank,knowledge}` 或 `kb*` → `rag-engineer`
   - 触及 `backend/src/{routes,db,middleware,auth*}` 或企业 RBAC/DLP/OTel → `backend-engineer`
   - 触及 `frontend/`、`packages/miniprogram/` 或 `packages/api-core/` → `frontend-engineer`
   - 触及 `docs/evals/` 或测试断言 → `eval-engineer`
3. **并行只读专项扫描 + 独立终审（二选一调度方式）**：
   - **L2 常规变更**：通过 `invoke_subagent` 并行启动所选领域专家（全程 `READ_ONLY`），收集报告后调用 `independent-reviewer` 交叉复核；
   - **L3 高风险/跨多包变更**：直接通过 `run_workflow` 执行动态编排脚本 [ai_review_workflow.py](./scripts/ai_review_workflow.py)，传入 `Args={"target": "<审查目标路径或主题>", "specialists": ["agent-engineer", "backend-engineer"]}`。
4. **输出裁决规范**：
   汇总输出《AI Engineering 审查报告》，必须包含：
   - 最终裁决：`APPROVED` / `CONDITIONAL_APPROVAL` / `REJECTED`（含任何 `P0` 或 `P1` 必判 `REJECTED`）；
   - 按 `P0 Blocker` / `P1 Critical` / `P2 Major` / `P3 Minor` 分级的问题表（精确 `file:line`、触发序列与修复验收条件）；
   - 残余未覆盖风险说明。
