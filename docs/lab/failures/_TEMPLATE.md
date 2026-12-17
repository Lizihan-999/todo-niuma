# FAIL-YYYYMMDD-NNN: <故障、回归或失败实验标题>

- **日期**：`YYYY-MM-DD`
- **根因分类**：`State/Idempotency` | `Multi-Agent/Livelock` | `Context/Memory-Poisoning` | `Retrieval/ACL` | `Security/RBAC-DLP` | `Eval-Confounding`
- **严重级别**：`P0` | `P1` | `P2`
- **复盘专家**：`<domain-engineer>` + `independent-reviewer`

## 1. 故障现象与爆炸半径
- 触发条件与可观测异常表现（附相关源码 `file:line`）：
- 受影响的端（Web / 小程序 / API / 数据表）：

## 2. 5-Whys 根因穿透（禁止停留在表面补丁）
1. 为什么发生表象错误？
2. 为什么上游状态允许该输入到达此处？
3. 为什么现有类型/门禁/测试未能拦截？

## 3. 反模式警示（Anti-Pattern）
- 严禁采用的治标叠补丁做法（如盲目加 `try/catch` 吞异常或静默自动重试未知写回合）：

## 4. 防复发固化落点
- 新增回归测试路径：
- 已同步写入哪册专家 Playbook（条目编号 `PB-...`）：
