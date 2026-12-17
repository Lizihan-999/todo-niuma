---
name: paper-review
description: >-
  Use this skill when the user asks to analyze, critique, or adapt an AI research paper, technical report,
  or frontier agent/memory/RAG/evaluation algorithm for todo-app or enterprise multi-agent projects (/paper-review).
---

# AI Paper Critique & Stack Adaptation (`paper-review`)

拆解学术论文或前沿技术报告，甄别隐含假设与基准混杂，评估迁移至本仓库纯 TypeScript 技术栈的真实收益与最小消融验证方案。

## 执行步骤

1. **按需检索既有实验室背景（Level 1 → Level 2）**：
   先读取 `docs/lab/INDEX.md`，查看是否已有同主题架构辩论（如 `docs/architecture-debates/01~04`）或历史论文记录（`docs/lab/papers/`），仅按需加载命中的 1–2 篇记录。
2. **算法理论与反事实拆解（委派 `ai-researcher`，只读）**：
   - 提炼核心机制、损失/打分函数与计算复杂度；
   - 揭露隐含前提（如依赖百亿参数重排器、依赖 Python 专有算子、数据集分布偏置或缺乏确定性基线对照）；
   - 设计可在本地证伪该论文有效性的最小控制变量消融实验（含 `Dumb-Strong` 简单启发式对照臂与信息池对等检查）。
3. **本栈工程落地成本评估（动态选 1 名对口研发专家，只读）**：
   - Agent 规划/多智能体协同方向 → `agent-engineer`
   - 长期记忆/上下文压缩方向 → `memory-engineer`
   - 检索/重排/知识接地方向 → `rag-engineer`
   - 评测/奖励归因方向 → `eval-engineer`
   结合仓库真实源码评估：在不引入 Python 后端服务的前提下，TypeScript 实现改造面、P95 延迟增量与降级兜底成本。
4. **架构准入裁决（委派 `chief-architect`，只读）**：
   综合研究与工程评估，给出明确裁决：
   - `Adopt-for-Trial`（准予在特性开关或离线消融集上试跑）
   - `Hold`（当前规模/收益比不足，明确触发重评的规模阈值）
   - `Reject`（与架构约束冲突或增益被混杂因素夸大）
5. **知识沉淀（按需）**：
   若用户确认归档，按 `docs/lab/papers/_TEMPLATE.md` 写入 `docs/lab/papers/PAPER-YYYYMMDD-NNN-<slug>.md` 并更新 `docs/lab/INDEX.md` 一行索引。
