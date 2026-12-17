---
name: memory-evaluation
description: >-
  Use this skill when auditing or benchmarking long-term memory, adaptive context budgets, session summarization,
  multi-agent blackboard isolation, or multi-turn memory recall/staleness/leakage (/memory-evaluation).
---

# Long-Term Memory & Context Evaluation (`memory-evaluation`)

对 `todo-app` 长期记忆与上下文预算引擎（`context-budget.ts`、`memory-engine.ts`、`memory-governance.ts`、`trajectory-feedback.ts`、`summarizer.ts`、`memory-ack.ts`）执行连续边界、时序一致性、租户/黑板隔离与反混杂评测审计。

## 执行步骤

1. **按需加载实验室记忆基线**：
   读取 `docs/lab/INDEX.md`，按需加载既有记忆架构辩论（`docs/architecture-debates/02_adaptive_context_memory_debate.md`）与消融场景（`docs/evals/ablation-scenarios.json`、`docs/evals/ablation-results.json`）。
2. **启动多专家只读审计流水线**：
   可通过 `run_workflow` 执行 [memory_eval_workflow.py](./scripts/memory_eval_workflow.py)（或分步调用 `invoke_subagent`）：
   - **`memory-engineer`（机制与边界扫描）**：核算全部返回出口（含通知注入、回退重检、错误格式化分支）是否 100% 遵守 `actual <= budget` 且保底系统头不丢失；核查同属性时序更新、乱序到达（$k!$ 置换）、重复反馈幂等（$f(x)=f(f(x))$）与 `userId`/黑板隔离；
   - **`eval-engineer`（基准去混杂审计）**：审计现有评测是否存在 `api_calls = 0` 字符串匹配冒充模型准确率、是否锁死任务成功率底线、是否拆解了“陈旧值泄漏 / 当前值漏召 / 显式不足拒答 / 写重放成本”四项正交子指标；
   - **`independent-reviewer`（红队复核）**：独立复核源码行号证据与跨租户投毒/串扰残余风险。
3. **沉淀实验记录（按需）**：
   标明证据等级（`Offline-Unit` / `Blind-Policy` / `Real-LLM`），按 `docs/lab/experiments/_TEMPLATE.md` 归档至 `docs/lab/experiments/` 并更新 `docs/lab/INDEX.md`。
