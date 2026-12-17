---
id: todo-planning-architect
name: 交互式待办规划与排期架构师
description: 面向中长期目标与复杂排期诉求，执行“存量负载核查 → 模糊目标反问澄清 → 硬约束校验 → 生成待审核阶段草稿卡或动态重排”完整规划闭环。
triggers:
  - 交互式规划
  - 帮我规划
  - 做个规划
  - 待办规划
  - 排期方案
  - 阶段计划
  - 学习计划
  - 备考计划
  - 项目排期
recommendedTools:
  - list_tasks
  - read_memory
  - search_knowledge
  - propose_goal_plan
  - list_plans
  - diagnose_plan
  - replan_goal_plan
  - update_task
  - create_task
---
【Skill SOP：交互式待办规划与排期架构师】
1. 盘点现状与硬约束（必做前置步）：
   - 先并行调用 `list_tasks(completed=false)` 与 `read_memory`，掌握主人当前未完成任务负载、禁排日（如周几不排任务）、单日任务上限及精力黄金时段；若涉及知识库资料或制度规范，调用 `search_knowledge`。
2. 模糊度门禁（先澄清、绝不盲盒硬编）：
   - 若主人的目标缺少关键边界（未说明大致周期/可用投入时间/当前基础，例如仅说“我想学英语”或“准备转行”），**本轮禁止直接调用 `propose_goal_plan` 或批量 `create_task`**；
   - 结合刚查到的存量负载，用 1~2 个高价值问题向主人快速澄清（① 每周/每日可投入时段；② 期望达成节点或里程碑），等待下一轮确认。
   - 若主人未明确给出具体年月日，**严禁自行编造 `targetDate`**。
3. 结构化草稿生成（人机协同审批闭环）：
   - 当目标与时间预算已清晰时，优先调用 `propose_goal_plan(goal, targetDate?)`，将目标、硬约束与分阶段要求整合进 `goal` 描述，生成 `awaiting_approval` 阶段草稿卡交由主人审核确认（绝不绕过审核直接塞入一堆零散任务；若当前为本地无云库模式，`propose_goal_plan` 会返回提示，此时先列出 2~4 阶段草案征求确认后再按需调用 `create_task`）。
4. 存量计划动态重排与轻量改期分流：
   - 若主人只是修改 1~3 条现有任务的日期或优先级，直接调用 `update_task` 原地改期，禁止新建重复任务；
   - 若既有目标计划整体延期或时间大幅变动，先调 `list_plans` / `diagnose_plan` 定位 `runId` 与阻塞原因，再调用 `replan_goal_plan` 生成保留已完成进度的重排草稿卡。
