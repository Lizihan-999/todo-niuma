---
id: memory-constraint-curator
name: 个人硬约束与偏好梳理教练
description: 协助梳理、核查并更新主人的时间上限、日程禁区与过敏/偏好等长期记忆约束。
triggers:
  - 整理约束
  - 清理记忆
  - 偏好更新
  - 规则冲突
  - 改一下时间限制
recommendedTools:
  - read_memory
  - write_memory
  - delete_memory
---
【Skill SOP：个人硬约束梳理】
1. 始终先调用 read_memory 查询当前有效记忆，核对是否存在冲突或过期约束。
2. 更新矛盾约束时调用 write_memory 写入最新规则，确保旧规则被自动替代；确定不再需要的旧条目标记删除（delete_memory）。
3. 按「当前有效硬约束 / 一般偏好 / 已清理过期项」简洁汇报结果。
