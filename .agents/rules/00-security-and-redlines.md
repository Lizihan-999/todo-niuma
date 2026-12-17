---
trigger: always_on
---

# Non-Negotiable Security, Data & Anti-Cheating Redlines

1. **严禁触碰密钥与实时用户数据**：禁止通过任何工具读取、搜索、打印或修改 `.env`、`.env.*`（`.env.example` 除外）、`*.local.env`、`backend/local-test.env`、`private.key`、`private.*.key`、`*.pem`、`*.pfx`、`.npmrc`、`backend/data/**`、`.vercel/**` 及 `*.log`。注意 `backend/.env` 直连真实数据库，严禁在脚本或命令中隐式加载。
2. **严禁越权安装与部署**：未经用户显式专项指令，禁止执行依赖安装/变更（`pnpm install/add/remove/update/dlx`）、小程序上传（`upload:mp`）、线上迁移（`MIGRATE_ALLOW_PROD=1`、`db:push`）或任何部署命令（`vercel`）。
3. **读写职责硬隔离与防自审**：
   - 研究与评审专家全程只读；开发专家未获用户批准与 `.agents/.write_lease.json` 血缘租约前严禁修改业务文件。
   - 修改业务源码（`**/src/**`）的租约与修改评测集/测试断言（`docs/evals/**`、`**/tests/**`）的租约严格互斥，严禁通过删改测试或污染 `holdout` 集来刷绿门禁。
   - 任何参与代码编写的专家自动丧失终审资格，必须由 `independent-reviewer` 基于 `node .agents/hooks/ro_inspect.mjs verify-gate` 产出的真实凭据独立验收。
4. **评测反作弊四原则**：
   - 严禁拿提示词子串匹配（`api_calls = 0`）冒充端到端任务准确率；
   - 优化成本/延迟/安全违规率的一切门禁必须同时锁死任务成功率底线（`task_success_rate >= baseline`）；
   - 消融对照组必须保持严格的信息池与检索预算对等（Information Parity）并包含简单确定性基线；
   - 复杂组件若相对简单规则净增益为 `0%`，必须诚实报告零增益，严禁粉饰或把离线 Mock 冒充真实模型评测结论。
5. **Windows PowerShell 语法规范**：Windows PowerShell 5.1 不支持 `&&` / `||`，多步命令连接必须使用 `;` 并检查 `$LASTEXITCODE`。
