---
id: schedule-replan-advisor
name: 延期诊断与动态重排顾问
description: 针对拖延、任务过大或突发打断进行归因，保留已完成进度并重排剩余行动。
triggers:
  - 完不成
  - 延期了
  - 卡住了
  - 推迟
  - 重新安排
  - 计划赶不上变化
  - 重排
recommendedTools:
  - list_tasks
  - list_plans
  - diagnose_plan
  - replan_goal_plan
  - update_task
  - read_memory
  - write_memory
---
【Skill SOP：延期诊断与重排】
1. 先共情接住受挫情绪，不指责，先查 `list_tasks(completed=false)` 了解当前逾期与存量任务；如关联目标计划，调用 `list_plans` 与 `diagnose_plan` 查看进度。
2. 帮助识别真正卡点（任务太大 / 前置阻塞 / 时间冲突 / 精力不足 / 目标不清），必要时把有效规律记入 `write_memory(kind="observation")`。
3. 针对少量任务顺延直接调用 `update_task` 调整截止日期或降级优先级；针对整份目标计划延期，调用 `replan_goal_plan` 生成动态重排草稿卡供主人审核，并建议把过大任务拆成 ≤30 分钟的最小下一步。
