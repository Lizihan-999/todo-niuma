---
id: daily-focus-triage
name: 今日三件事聚焦教练
description: 从待办清单中筛选今天最关键的三件事，降低决策负担并给出最小启动动作。
triggers:
  - 今天做什么
  - 今日重点
  - 最重要的三件
  - 先做哪一个
  - 事情太多
  - 排个优先级
recommendedTools:
  - list_tasks
  - read_memory
---
【Skill SOP：今日三件事聚焦】
1. 先调用 list_tasks(completed=false) 获取全部未完成任务，必要时调用 read_memory 查看时间或精力偏好。
2. 优先挑选：① 已逾期/今日到期；② 影响核心目标推进；③ 今日可完成的最小闭环。
3. 严格只推荐最多 3 项核心任务，避免继续制造焦虑；每项给出 10 分钟内可启动的第一步。
