---
trigger: model_decision
description: "Use when making architectural decisions, reviewing papers, designing/auditing experiments, diagnosing past failures, or loading/updating expert playbooks under docs/lab/."
---

# On-Demand Team Knowledge & Expert Playbook Protocol

禁止将历史决策、论文笔记或实验日志全量塞入常驻提示词，严格采用**三级按需加载**：

## 1. 三级按需检索流程

- **Level 0（常驻零开销）**：日常单点问答不加载历史文档。
- **Level 1（轻量索引扫描）**：涉及架构演进、算法选型、消融实验或历史故障时，先只读 `docs/lab/INDEX.md`（每条记录仅一行元数据与标签，同时索引了仓库既有的 `docs/arch/*`、`docs/architecture-debates/*`、`docs/evals/*`）。
- **Level 2（精准单篇加载）**：仅对标签命中当前模块/议题的 `1–3` 篇具体文档调用 `read_file`；专家启动时仅按需加载其本人对应的 `docs/lab/playbooks/<expert-name>.md`。

## 2. 四类实验室知识分库规范

- **技术决策记录（ADR）**：`docs/lab/decisions/ADR-YYYYMMDD-NNN-<slug>.md`（对照 `_TEMPLATE.md`）
- **论文研究记录**：`docs/lab/papers/PAPER-YYYYMMDD-NNN-<slug>.md`（对照 `_TEMPLATE.md`）
- **实验结果记录**：`docs/lab/experiments/EXP-YYYYMMDD-NNN-<slug>.md`（必须标明环境真实性等级：`Offline-Unit` / `Local-Isolated-PG` / `Real-LLM-Holdout`，未在真实模型跑过严禁虚构指标）
- **失败经验记录**：`docs/lab/failures/FAIL-YYYYMMDD-NNN-<slug>.md`（5-Whys 根因与防复发回归落点）

每新增一篇记录，同步在 `docs/lab/INDEX.md` 对应分表追加一行索引。

## 3. 专家专属经验账本（`docs/lab/playbooks/<expert>.md`）防毒化治理

1. **禁止直接手写篡改**：`pre_tool_guard.mjs` 已物理封禁对 `docs/lab/playbooks/**` 的直接 `write_file` / `edit_file`。
2. **验真入册门禁**：子小队与专家只能产出经验提名（`EXPERIENCE_CANDIDATE`）。仅在同时满足以下两项时，才可通过 `node .agents/hooks/playbook_commit.mjs` 提交入册：
   - **AST/声明级真实符号锚定**：指定真实存在的仓库源文件 `--file` 与代码中真实声明的标识符 `--symbol`（由脚本自动计算 35 行窗口归一化 `snippet_sha256`，抗行号整体平移）；
   - **独立终审或正式记录背书**：`--verdict-ref` 必须关联 `APPROVED:<receipt_sha256>` 或正式 `ADR-/EXP-/FAIL-` 编号（被 `REJECTED` 的方案不得作为成功经验入册，仅可沉淀为反模式）。
3. **容量封顶与保鲜巡检**：每册严格封顶 **`<= 15 条` 且 `<= 8 KB`**，划分为**置顶不淘汰 `P0` 铁律**与**滚动淘汰 `P1/P2` 经验**；日常通过 `node .agents/hooks/ro_inspect.mjs verify-playbooks` 检查符号哈希漂移，失效锚点立即隔离或更新。
