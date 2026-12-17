---
trigger: model_decision
description: "Use when routing tasks across the 10 AI Engineering Lab experts, running the 8-stage feature lifecycle, launching orthogonal micro-squad workflows, or acquiring/revoking write leases."
---

# Team Orchestration, Complexity Routing & Write-Lease Protocol

## 1. 三级复杂度动态路由（控制协调税，不盲目全员激活）

- **L1 轻量级（单文件定位 / 局部咨询 / 简单纯只读问答）**：
  主控直答或仅通过 `invoke_subagent` 委派 **1 名** 最对口专家，零小队嵌套。
- **L2 标准级（单包或双包常规修复 / 常规特性 / 专项代码审查）**：
  按领域矩阵委派 **1–2 名** 对口专家 → 开发完成后运行 `node .agents/hooks/ro_inspect.mjs verify-gate` → 必须委派 `independent-reviewer` 做非实现者终审。
- **L3 关键级（跨包契约变更 / Multi-Agent 拓扑或 LangGraph 状态图演进 / 企业 RBAC-ACL 权限穿透 / 数据库加性迁移 / 发版门禁）**：
  完整执行 **8 阶段闭环**，并在分析或终审阶段调用 `squad-debrief-distill` / `ai-review` / `release-review` 的 `run_workflow` 动态工作流启动三视角正交质询。

### 领域选人参考矩阵
- **Multi-Agent 拓扑 / 状态机 / 工具幂等 / OBO 代理鉴权**：`chief-architect` + `agent-engineer` + `backend-engineer` + `eval-engineer` + `independent-reviewer`
- **长期记忆 / 多 Agent 私有-共享黑板隔离 / 上下文预算**：`memory-engineer` + `agent-engineer` + `eval-engineer` + `independent-reviewer`
- **知识库检索 / 检索前 ACL 权限裁剪 / 混合重排**：`rag-engineer` + `memory-engineer`（预算协同）+ `eval-engineer` + `independent-reviewer`
- **企业安全 / RBAC-ABAC / DLP 脱敏 / OTel 可观测性与 FinOps**：`chief-architect` + `backend-engineer` + `independent-reviewer`
- **双端交互（Web + 微信小程序）与 HITL 审批状态流**：`product-manager` + `frontend-engineer` + `backend-engineer` + `independent-reviewer`

## 2. 重要任务 8 阶段硬门禁协议

1. **需求确认**：澄清目标场景、双端边界、HITL 人工确认点与异常降级交互（按需委派 `product-manager`）；存在关键歧义时先向用户提问确认。
2. **独立分析（全只读并行）**：相关专家在互不可见的独立子会话中基于真实源码行号独立取证，严禁共享草稿锚定。
3. **技术讨论**：主控提取各方分歧点，必要时委派 `chief-architect` 进行架构、幂等与拓扑必要性裁决（能用确定性 DAG 解决的流程严禁过度多智能体化）。
4. **方案设计**：输出明确的文件修改白名单（`allowedPaths`）、向后兼容与开关回滚路径、以及客观验证指标。
5. **用户确认（硬门禁）**：向用户展示方案与拟修改文件清单，**未获用户明确批准前绝不进入开发阶段**。
6. **开发（血缘写租约机制）**：
   - 用户批准后，主控通过 `write_file` 更新 `.agents/.write_lease.json`（触发客户端 `force_ask` 确认），填入当前主控 `issuerConversationId`、`issuerTranscriptPath`、唯一获权 `ownerAgent`（严禁填只读专家）、`expiresAt`（≤ 30 分钟）、最小化 `allowedPaths` 以及互斥 `deniedPaths`（锁定 `docs/evals/**` 与 `**/tests/**`）；
   - 通过 `invoke_subagent(TypeName=ownerAgent)` 启动该开发专家执行最小化修改；
   - 开发专家返回后立即将 `.agents/.write_lease.json` 重置回 `{"mode": "READ_ONLY"}`（`Stop` Hook 亦会自动兜底回收）。
7. **独立验证（非实现者铁律）**：
   - 执行 `node .agents/hooks/ro_inspect.mjs verify-gate` 生成带 SHA-256 的真实 `git status/diff` 与无密钥隔离检查凭据；
   - 必要时由 `eval-engineer` 核查评测基准与多跳轨迹责任归因；
   - 交由 `independent-reviewer` 独立裁决（`APPROVED` / `CONDITIONAL_APPROVAL` / `REJECTED`）；若为 `REJECTED` 必须退回阶段 6 修复并复审。
8. **汇总交付**：汇总变更摘要、验证凭据哈希、残余风险，并按需归档实验室知识记录与经 `APPROVED` 背书的专家 Playbook 条目。
