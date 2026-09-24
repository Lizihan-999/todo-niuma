# 部署说明

## CloudBase 容器部署

### 前置条件

1. 安装 CloudBase CLI：`npm i -g @cloudbase/cli`
2. 登录：`tcb login`
3. 创建环境并获取 ENV_ID

### 环境变量

在 CloudBase 控制台或 `cloudbaserc.json` 中配置以下环境变量：

| 变量名 | 说明 |
|--------|------|
| `DATABASE_URL` | Neon Postgres 连接串 |
| `JWT_SECRET` | JWT 签名密钥 |
| `WX_APPID` | 微信小程序 AppID |
| `WX_SECRET` | 微信小程序 AppSecret |
| `DASHSCOPE_API_KEY` | 百炼 API Key（共享兜底） |
| `AI_KEY_ENCRYPTION_SECRET` | 用户钥匙加密密钥 |

### 部署步骤

```bash
# 1. 在项目根目录执行
cd d:\todo-app

# 2. 使用 CloudBase CLI 部署（指定配置文件）
tcb framework deploy --config deploy/cloudbase/cloudbaserc.json
```

### Docker 本地测试

```bash
# 构建镜像
docker build -f backend/Dockerfile -t todo-backend .

# 运行（需传入环境变量）
docker run -p 3301:3301 \
  -e DATABASE_URL="..." \
  -e JWT_SECRET="..." \
  todo-backend
```

## 数据库迁移

首次部署或 schema 变更后执行：

```bash
# 预览（dry-run，不连库）
cd backend && pnpm migrate:dry

# 执行（需显式授权）
MIGRATE_ALLOW_PROD=1 pnpm migrate
```
