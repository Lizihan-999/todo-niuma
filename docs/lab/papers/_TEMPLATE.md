# PAPER-YYYYMMDD-NNN: <论文或技术报告标题>

- **来源 / 年份**：`<Authors / Venue / URL>`
- **评审日期**：`YYYY-MM-DD`
- **方向标签**：`multi-agent` | `planning` | `memory` | `hybrid-rag` | `rerank` | `eval`
- **本栈采纳状态**：`Adopt-for-Trial` | `Hold` | `Reject`
- **评审专家**：`ai-researcher` + `<domain-engineer>` + `chief-architect`

## 1. 核心机制形式化摘要
- 解决的确切问题与算法核心步骤（不抄宣传语，直述输入→变换→输出）：

## 2. 隐含假设、混杂因素与失效边界
- 原论文实验依赖的前提（模型尺寸、数据集分布、算力开销、是否有简单启发式基线对比）：
- 极端/对抗输入下的退化行为：

## 3. `todo-app` 纯 TypeScript 栈适配评估
- 对应本仓库模块路径：
- 延迟增幅、Token 倍率与外部服务故障时的本地降级影响：

## 4. 可证伪最小消融实验设计
- **对照基线（Dumb-Strong Deterministic Baseline）**：
- **信息池与预算对等约束（Information Parity）**：
- **正交子指标与最低任务成功率护栏**：
