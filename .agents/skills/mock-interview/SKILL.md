---
name: mock-interview
description: >-
  Use this skill when the user wants an AI Engineering technical mock interview, system design grill,
  or architecture defense grounded in todo-app, enterprise AI governance, and multi-agent systems (/mock-interview).
---

# Grounded AI Engineering Mock Interview (`mock-interview`)

基于本仓库真实 AI 工程体系（LangGraph 状态机与事务幂等、自适应上下文与分层记忆、ACL-aware 混合 RAG 与重排、去混杂消融评测、双端流式交互）开展高仿真技术深挖面试与独立复盘评分（全程只读）。

## 执行步骤

1. **面试建档（1 次简明确认）**：
   确认候选人目标赛道与难度（未指定时默认采用“高级 AI Agent / Multi-Agent 系统工程师 · 3 轮递进深挖”）：
   - **赛道 A**：Agent & Multi-Agent 编排、幂等状态恢复与 OBO 安全（主考：`chief-architect` + `agent-engineer`）
   - **赛道 B**：长期记忆、多智能体黑板隔离与连续上下文预算工程（主考：`memory-engineer` + `eval-engineer`）
   - **赛道 C**：企业级 ACL-aware Hybrid RAG、重排与保留集防泄漏消融（主考：`rag-engineer` + `ai-researcher`）
   - **赛道 D**：全栈 AI 产品架构、双端流式异常恢复与 LLMOps 可观测性（主考：`backend-engineer` + `frontend-engineer`）
2. **递进式追问（每轮仅抛 1 道主问题 + 1–2 个反事实边界追问，禁止一次性倾倒题库）**：
   - **第 1 轮（机制与架构选型）**：例如“何时应该拒绝拆分为 Multi-Agent 而改用确定性图节点？”
   - **第 2 轮（故障注入与极端竞态）**：例如“任务已落库但检查点提交前进程崩溃，或返回 `TURN_OUTCOME_UNKNOWN` 时，前端、路由与效果表如何协同保证零重复副作用？”
   - **第 3 轮（评测去混杂与企业安全穿透）**：例如“如何设计实验证明你的记忆路由真的优于固定启发式基线而非占了信息池不对等的便宜？检索前 ACL 为什么不能放到 Rerank 之后？”
3. **独立客观评分卡（面试结束时强制委派 `independent-reviewer`）**：
   由未参与出题引导的 `independent-reviewer` 按 4 维量表（每项 1–5 分）出具《模拟面试诊断报告》：
   - 架构取舍与第一性原理深度
   - 分布式幂等、崩溃恢复与企业安全意识
   - 评测科学性与反基准作弊能力
   - 结合本仓库源码的落地改进建议与参考答案锚点（精确到仓库真实文件与符号）。
