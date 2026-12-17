---
name: squad-debrief-distill
description: >-
  Use this skill when a complex L3 task requires an expert to deploy its 3-lens orthogonal subordinate micro-squad,
  conduct permutation-invariant cross-examination debriefing, and distill AST-anchored lessons into the expert's
  playbook (/squad-debrief-distill).
---

# Orthogonal Micro-Squad Debrief & Verified Experience Distillation (`squad-debrief-distill`)

解决传统“子智能体依次汇报”中的三大作弊顽疾：**单窗口角色扮演伪造子会话**、**串行顺从复读（Sycophancy）**、以及**无锚点幻觉经验污染专家提示词**。

## 核心反作弊设计

1. **真实独立会话 + 零提权风险**：
   由主控通过 `run_workflow` 运行 [squad_debrief_workflow.py](./scripts/squad_debrief_workflow.py)，为目标专家启动 3 个**正交职责子会话**（全部复用该专家受门禁约束的 `type_name`，不启用 `define_subagent`，全程 `READ_ONLY`）。
2. **两轮持久化会话（盲测取证 → 置换不变交叉质询 → 温态合成）**：
   - **Phase 1（并行独立盲测）**：Python 从磁盘确定性读取 `docs/lab/playbooks/<expert>.md` 全文注入提示词；3 个子会话分别担任 `① 数据流与实现追踪员`、`② 反例、竞态与边界猎手`、`③ 跨包契约、调用链与回归审计员` 独立搜集 `file:line` 证据；
   - **Phase 2（置换不变交叉述职）**：在同一批持久化子会话的 **Turn 2** 中，同时注入匿名化后的 `[报告A, 报告B, 报告C]`，强制每个子会话仅输出**差分质询（独立代码印证 / 反例推翻 / 遗漏盲区）**；
   - **Phase 3（温态主会话合成）**：直接复用已握有一手源码记忆的 `1号温态子会话`（Turn 3）合成正式交付报告与 `experience_candidates`；
   - **Phase 4（Python 确定性符号锚点验真）**：工作流脚本在本地自动校验每条经验提名的 `anchor_file` 与代码中真实声明的 `anchor_symbol` 并计算归一化 `snippet_sha256`，凡符号不存在或命中敏感路径者直接由程序标记 `HALLUCINATED_ANCHOR_REJECTED`。
3. **Stage-7 验真后受控入册**：
   - 纯研究/架构任务经用户认可（或研发任务经第 7 阶段 `independent-reviewer` 签发 `APPROVED:<receipt_sha256>`）后，主控调用受控提交器将通过验真的条目写入该专家专属账本：
     `node .agents/hooks/playbook_commit.mjs --expert <expert> --tier P1 --file <rel_file> --symbol <symbol> --title "<title>" --anti-pattern "<anti>" --rule "<rule>" --verdict-ref "APPROVED:<sha256>"`

## 调用方式

```python
# 通过 run_workflow 工具调用：
run_workflow(
    ScriptPath="D:/todo-app/.agents/skills/squad-debrief-distill/scripts/squad_debrief_workflow.py",
    Cwd="D:/todo-app",
    Description="Run 3-lens orthogonal squad debrief and AST anchor verification",
    Args={
        "expert": "agent-engineer",
        "task": "Audit chat_turns and plan_task_effects idempotency and recovery boundaries"
    }
)
```
