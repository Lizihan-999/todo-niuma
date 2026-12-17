# AI Engineering Lab — On-Demand Knowledge Index

> **按需加载规范**：禁止把本目录下的历史全文常驻塞入系统提示词。执行任务时先扫读本轻量索引表，仅对命中当前模块标签的 `1–3` 篇具体文档调用 `read_file`。

---

## 1. 仓库既有架构与评测基线资产（零侵入增量挂载）

| 编号 / 资产 | 领域标签 | 状态 | 一句话摘要 | 相对路径 |
| :--- | :--- | :---: | :--- | :--- |
| `ARCH-BASE-01` | `agent`, `langgraph`, `idempotency`, `rollout` | Active | 双轨聊天图/回退 Loop、通用目标规划图、回合与工具效果事务幂等及开关发布顺序 | [agent-platform-target.md](../arch/agent-platform-target.md) |
| `ARCH-BASE-02` | `plans`, `goal-agent`, `resume`, `hitl` | Active | 目标规划接口、草稿人工审核、`plan_task_effects` 恢复核对与 30 个中文目标评测规范 | [goal-agent.md](../arch/goal-agent.md) |
| `ARCH-BASE-03` | `plans`, `weekly_legacy`, `compat` | Legacy-Compat | 旧一周计划设计及 `weekly_legacy` 检查点向后兼容路径 | [weekly-plan.md](../arch/weekly-plan.md) |
| `DEBATE-BASE-01` | `rag`, `hybrid`, `rerank`, `router` | Reference | 混合 RAG 检索引擎、查询路由与重排架构辩论记录 | [01_rag_pipeline_debate.md](../architecture-debates/01_rag_pipeline_debate.md) |
| `DEBATE-BASE-02` | `memory`, `context-budget`, `governance` | Reference | 自适应上下文预算与长期记忆治理架构辩论记录 | [02_adaptive_context_memory_debate.md](../architecture-debates/02_adaptive_context_memory_debate.md) |
| `DEBATE-BASE-03` | `skills`, `mcp`, `tools`, `obo` | Reference | Skills 与 MCP 工具桥接边界架构辩论记录 | [03_skills_mcp_debate.md](../architecture-debates/03_skills_mcp_debate.md) |
| `DEBATE-BASE-04` | `eval`, `ablation`, `rollout` | Reference | 灰度放量、消融实验设计与仿真验证架构辩论记录 | [04_rollout_ablation_simulation_debate.md](../architecture-debates/04_rollout_ablation_simulation_debate.md) |
| `EVAL-BASE-01` | `eval`, `rag`, `sample`, `holdout` | Active | RAG 优化说明及样本集/保留集基准（调参时禁读 `rag-holdout-queries.json`！） | [rag-optimization.md](../evals/rag-optimization.md) |
| `EVAL-BASE-02` | `eval`, `memory`, `ablation` | Active | 上下文与记忆多场景消融测试集与离线结果 | [ablation-scenarios.json](../evals/ablation-scenarios.json) |
| `OPS-BASE-01` | `release`, `migration`, `checklist` | Active | 上线前迁移、安全与烟雾检查清单 | [LAUNCH_CHECKLIST.md](../LAUNCH_CHECKLIST.md) |
| `FAIL-BASE-01` | `postmortem`, `db`, `security`, `e2e` | Archived | 2026-09-24 数据库迁移、安全加固与双端修复复盘报告 | [correction-report-2026-09-24.md](../correction-report-2026-09-24.md) |

---

## 2. 技术决策记录（ADR — `docs/lab/decisions/`）

模板：[decisions/_TEMPLATE.md](./decisions/_TEMPLATE.md)

| 编号 | 日期 | 模块标签 | 状态 | 决策摘要 | 文件路径 |
| :--- | :---: | :--- | :---: | :--- | :--- |
| *(待新增)* | — | — | — | 按 `ADR-YYYYMMDD-NNN-<slug>.md` 新增并在此追加一行 | — |

---

## 3. 论文研究记录（Papers — `docs/lab/papers/`）

模板：[papers/_TEMPLATE.md](./papers/_TEMPLATE.md)

| 编号 | 日期 | 研究方向标签 | 采纳状态 | 核心机制与本栈适配结论 | 文件路径 |
| :--- | :---: | :--- | :---: | :--- | :--- |
| *(待新增)* | — | — | — | 按 `PAPER-YYYYMMDD-NNN-<slug>.md` 新增并在此追加一行 | — |

---

## 4. 实验与评测结果记录（Experiments — `docs/lab/experiments/`）

模板：[experiments/_TEMPLATE.md](./experiments/_TEMPLATE.md)

| 编号 | 日期 | 评测域标签 | 证据等级 | 实验对照结论摘要 | 文件路径 |
| :--- | :---: | :--- | :---: | :--- | :--- |
| *(待新增)* | — | — | — | 按 `EXP-YYYYMMDD-NNN-<slug>.md` 新增并在此追加一行 | — |

---

## 5. 失败经验与故障复盘记录（Failures — `docs/lab/failures/`）

模板：[failures/_TEMPLATE.md](./failures/_TEMPLATE.md)

| 编号 | 日期 | 根因分类标签 | 状态 | 故障反模式与固化落点 | 文件路径 |
| :--- | :---: | :--- | :---: | :--- | :--- |
| *(待新增)* | — | — | — | 按 `FAIL-YYYYMMDD-NNN-<slug>.md` 新增并在此追加一行 | — |

---

## 6. 10 名专家专属实战经验账本（Playbooks — `docs/lab/playbooks/`）

> 单册封顶 `<= 15 条` 且 `<= 8 KB`；直接手写被 `pre_tool_guard.mjs` 物理拦截，须经 Stage-7 `APPROVED` 后通过 `node .agents/hooks/playbook_commit.mjs` 验真写入。

- [chief-architect.md](./playbooks/chief-architect.md) | [product-manager.md](./playbooks/product-manager.md) | [ai-researcher.md](./playbooks/ai-researcher.md) | [agent-engineer.md](./playbooks/agent-engineer.md) | [memory-engineer.md](./playbooks/memory-engineer.md)
- [rag-engineer.md](./playbooks/rag-engineer.md) | [backend-engineer.md](./playbooks/backend-engineer.md) | [frontend-engineer.md](./playbooks/frontend-engineer.md) | [eval-engineer.md](./playbooks/eval-engineer.md) | [independent-reviewer.md](./playbooks/independent-reviewer.md)
