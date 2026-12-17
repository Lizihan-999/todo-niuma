# 修正验收报告 · 2026-09-24

范围：D:/todo-app，基于 c203a47，在原工作目录修改；未提交、推送或部署。所有自动化使用本地临时数据或模拟外部响应，没有调用真实 AI、微信审核或生产数据库。

## 实现与验证

| 项目 | 修正结果 | 自动化证据 |
| --- | --- | --- |
| F1 小程序密码登录 | 登录/注册显式请求 Bearer token，凭证缺失拒绝进入登录态；Web 保留 HttpOnly Cookie | 后端注册/登录/Bearer鉴权/错误凭证，MP token存储、恢复与退出 |
| F2 账号缓存 | profile/tags缓存按用户、会话代次和重置代次隔离，晚到查询和修改不覆盖新账号；多个组件同步重置 | account-cache：A→退出→B、在途请求与修改、多组件状态同步 |
| F3 流式终止 | HTTP错误、JSON回退、正常done、SSE error、缺终帧、取消都能结束；处理分片UTF-8及重复终帧，切会话使旧回调失效 | MP适配器及真实useChat Promise测试；浏览器模拟错误后再次发送 |
| F4 模型与用量 | 显式模型贯穿各轮，finalModel对应实际回复；补偿轮计入自己的模型，不覆盖回复模型；分模型持久化、恢复和估算 | 提前收敛、多轮、强制直答、降级、流式、off开关、补偿轮、缺usage、混合模型与历史未知记录 |
| F5 内容检查入口 | 校验真实chat/send.message、任务/KB单条与批次、上传解析后的文本；明确拒绝在写入之前结束整个批次 | 真实Express路由HTTP测试；批次第二条拒绝后任务数仍为0；multipart文本拒绝；故障放行及后续拒绝 |
| F6 可选空配置 | preprocess内层允许undefined，可选空值正常启动；生产JWT及非法枚举仍报错 | 子进程启动验证，不修改真实环境文件 |
| 验收补充：JSON账号归属 | 本地任务/标签按userId隔离，禁止跨用户改删和打卡；统计、同名标签唯一性也按用户处理；账号ID随文件持久化 | JSON仓储跨账号读写/重载测试；同页面退出并切号的浏览器用例 |

## 运行结果

- `corepack pnpm test`：后端 84、Web 78、小程序 6，共 **168 项通过**（含数据库集成用例），无跳过用例。
- `corepack pnpm typecheck`：五个工作区包通过。
- `corepack pnpm --filter @todo/frontend build`：上一轮通过，本轮未改动前端代码。现有文档解析相关chunk超过500KB的提示仍存在。
- `corepack pnpm build:mp`：上一轮通过，产物位于 packages/miniprogram/dist/build/mp-weixin。
- `corepack pnpm test:e2e --reporter=line`：上一轮 **13 项通过**（2.3分钟），包含同页面账号切换及聊天错误后恢复用例；本轮服务端改动通过真实HTTP + 内存PostgreSQL集成测试覆盖。
- `corepack pnpm --filter backend migrate:dry`：通过，预览26条步骤，包含usage_details补列；没有连接数据库。

E2E使用33391/35173端口、独立临时JSON文件，禁止复用已运行服务。聊天E2E模拟模型接口；账号、任务、标签与档案流程使用真实本地后端。

## 数据兼容与部署顺序

1. 部署新版后端前先执行：`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS usage_details JSONB;`。完整init-schema脚本已同步，采用可空列，老版本程序仍可共存。本轮已在一次性 PGlite 内存PostgreSQL中执行实际初始化脚本，覆盖旧库升级两次、空库初始化及仓储SQL；独立PostgreSQL/Neon部署环境尚未验收。
2. 旧聊天记录保留token总数，模型未知部分按兜底价估算，不虚构历史模型。不含摘要、embedding、rerank、语音以及未返回usage的调用；不是完整账单，单价没有在本次更新。
3. 本地旧JSON无归属数据保留，只归内部local身份，不自动归给任意注册账号。需要导入历史任务时，先备份并明确目标账号归属。本次没有改写backend/data/db.json。
4. JSON账号ID现在随users数组保存，防止重启后新任务失去账号归属；个人档案及AI Key仍沿用进程内存存储。长期使用和部署仍应使用Postgres。

## 尚需真实环境验收

- 独立PostgreSQL/Neon测试实例上的连接、权限、网络传输与生产版本兼容；迁移、写入、读回及旧记录兼容已在内存PostgreSQL中验证。
- 微信开发者工具/真机的登录恢复、网络超时、取消，以及实际SDK的分块回调行为。
- 使用测试账号验证微信审核和真实模型调用、价格与usage返回。

审核策略仍对未配置微信、无openid、服务故障放行；这代表跳过审核，不是审核通过。图片二进制异步审核回调闭环尚未实现。请求预算主要约束模型调用，所有工具的取消与幂等需要另行完善。检索现状为pgvector + ILIKE + RRF + rerank，未实现BM25。


## 本轮继续修正与数据库验收

### 修复任务批量审核的字段偏差

上一轮审核及测试误用了 `/api/tasks/batch` 的 `items` 字段，实际接口使用 `tasks`。改成真实请求结构后，测试确认修复前含拒绝内容的批次仍返回201并写入，修复后返回400/CONTENT_BLOCKED且没有部分落库。任务批次现在读取 `tasks`，知识库批次仍读取 `items`。这次修复由JSON仓储HTTP测试和PostgreSQL仓储HTTP测试共同覆盖。

### 可重复执行的数据库测试

新增 `backend/tests/postgres-contract.test.ts` 和仅测试使用的 `helpers/postgres.ts`；开发依赖固定为 PGlite 0.5.8、pgvector插件0.0.9，未更换生产数据库驱动。

运行：`corepack pnpm --filter backend test:postgres`。默认 `corepack pnpm test` 也包含它。7个测试计数（1个父用例、6个子用例）全部通过：

1. 实际 `init-schema.ts` 对旧结构连续执行两次，历史内容和token数保留，usage明细保持未知。
2. 混合模型JSONB用量批量写入，重建仓储对象后准确读回；同批消息顺序保持一致。
3. 非法消息批次全部回滚；重叠发起的写请求正确累计消息计数；会话删除级联清理。
4. 实际Express路由与JWT鉴权下，跨账号读、改、删任务/标签、每日打卡及会话详情均被拒绝；任务批次审核在写入前拦截。
5. 1024维pgvector与ILIKE关键词检索仅返回所属账号的数据。
6. 清空临时内存库后，通过实际初始化脚本重新创建8张表及必要列，再写入并读取用量。

测试保留生产Neon驱动的参数化SQL构造和结果解析，仅把HTTP数据库传输替换为内存引擎。连接串固定为offline.invalid并在适配器中断言，无生产连接。临时库关闭后释放；未使用开发者任务库。

边界：PGlite为单连接内存引擎，测试不代表云端网络、连接池、权限配置或多连接事务锁已通过验收；微信真机和真实模型/审核服务仍待验证。引擎用法依据 [PGlite文档](https://pglite.dev/docs/) 和 [pgvector扩展文档](https://pglite.dev/extensions/)。
