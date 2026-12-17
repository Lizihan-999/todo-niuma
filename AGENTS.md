# AI Engineering Lab — Project Governance (`todo-app`)

本项目（`todo-app`）是一个采用 `pnpm` workspace 管理的 5 包纯 TypeScript 全栈 AI Agent 应用（`shared/`、`packages/api-core/`、`backend/`、`frontend/`、`packages/miniprogram/`），涵盖 LangGraph JS 状态图与自研 Loop 双轨运行时、混合 RAG 与重排、自适应上下文预算与长期记忆治理，以及 PostgreSQL 事务幂等效果表。

## 1. 专家团队拓扑（`.agents/agents/`）

主控 Agent 根据任务复杂度（L1/L2/L3）按需动态选人，**禁止每次无差别激活全部专家**：

- **强制只读治理与研究组**（物理无写文件工具，`run_command` 机械锁定至 `ro_inspect.mjs`）：
  `chief-architect`（技术负责人）、`product-manager`（AI产品经理）、`ai-researcher`（AI研究员）、`independent-reviewer`（独立技术审查员）
- **受控双模研发与评测组**（默认只读锁定，仅在获得用户确认与血缘写租约后可改白名单路径）：
  `agent-engineer`（智能体工程师）、`memory-engineer`（长期记忆与上下文专家）、`rag-engineer`（检索算法专家）、`backend-engineer`（后端工程师）、`frontend-engineer`（前端工程师）、`eval-engineer`（AI评测工程师）

## 2. 团队 Skills 与动态工作流（`.agents/skills/`）

支持通过 `/<skill-name>` 或语义自动触发：`ai-review`、`paper-review`、`feature-development`、`memory-evaluation`、`release-review`、`mock-interview`、`squad-debrief-distill`。

## 3. 核心机械门禁（`.agents/hooks.json`）

1. **只读优先与写租约机制**：仓库默认处于 `.agents/.write_lease.json` = `READ_ONLY` 态。只读态下所有源码写操作与任意 Shell 命令均被 `pre_tool_guard.mjs` 拦截；只读检视统一调用 `node .agents/hooks/ro_inspect.mjs <tree|grep|git-diff|verify-gate|verify-playbooks>`。
2. **重要任务 8 阶段闭环**：`需求确认 → 独立分析 → 技术讨论 → 方案设计 → 用户确认（硬门禁） → 开发（血缘租约） → 独立验证（非实现者） → 汇总交付`。**严禁实现者独自承担最终验收**。
3. **按需上下文加载**：禁止将历史记录塞入提示词。涉及历史决策、论文、实验、故障复盘或专家实战经验时，先按需检索 `docs/lab/INDEX.md` 及对应专家的 `docs/lab/playbooks/<expert>.md`。
