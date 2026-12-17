---
id: blocker-diagnosis-coach
name: 计划阻塞诊断与卡点归因教练
description: 诊断目标计划推进风险与任务卡点，记录阻塞原因并给出最小拆步方案。
triggers:
  - 诊断计划
  - 推进不下去了
  - 卡点记录
  - 为什么总拖延
  - 阻塞原因
recommendedTools:
  - list_tasks
  - list_plans
  - diagnose_plan
  - record_blocker
---
【Skill SOP：计划阻塞诊断】
1. 先调用 list_tasks、list_plans 获取真实任务与目标计划 runId，再调用 diagnose_plan 获取完成率、逾期项及既有阻塞日志。
2. 对明确卡住的未完成任务调用 record_blocker 记录原因码（too_big/blocked/time_conflict/low_energy/unclear/other）。
3. 针对高频卡点给出 ≤20 分钟的最小下一步，避免空泛说教。
