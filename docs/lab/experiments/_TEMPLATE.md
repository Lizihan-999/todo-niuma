# EXP-YYYYMMDD-NNN: <实验或消融评测标题>

- **日期**：`YYYY-MM-DD`
- **证据真实性等级**：`Tier-A: Real-LLM + Isolated-DB` | `Tier-B: Blind Deterministic Policy` | `Tier-C: Offline Unit/Contract`
- **数据集与防泄漏声明**：`<dataset path>`（确认调参期零接触 `holdout` 保留集：`YES/NO`）
- **执行与审计专家**：`eval-engineer` + `independent-reviewer`

## 1. 实验假设与控制变量
- **待证伪假设**：
- **信息池、检索器与 Token 预算对等核查**：

## 2. 对照结果与正交子指标表

| 实验臂（Arm） | 任务成功率 / 有效率（保底护栏） | 当前值命中 / 召回 | 陈旧值泄漏 / 越权率 | 显式拒答准确率 | 重复副作用数 | P50 / P95 延迟与 Token |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| 简单确定性基线 | | | | | | |
| 现有生产路径 | | | | | | |
| 候选实验方案 | | | | | | |

## 3. Multi-Agent / 多节点轨迹级失败归因
- 坏例按责任节点拆解（Router / ACL / Retriever / Planner / Tool Effect / Summarizer）：

## 4. 真实结论（零增益必须诚实报告）
- **净增益判定**：（若净增益 ≤ 0%，明确建议关闭或保持基线）
- **复现命令与原始产物路径**：
- **当前环境未覆盖的盲区声明**：
