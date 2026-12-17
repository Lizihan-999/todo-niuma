import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { defineConfig, devices } from '@playwright/test';

/**
 * E2E 数据隔离（任务 #84）：
 * 后端 JsonRepo 默认落盘 backend/data/db.json（开发者真实本地数据）。
 * E2E 每次运行都会注册随机新用户并增删任务，绝不能污染它——
 * 用 TODO_DB_PATH 把落盘重定向到系统临时目录（store.ts resolveDbPath 惰性读取，
 * 与 backend/tests/_isolate-db.ts 同款隔离手法）。
 * 每次运行创建独立临时库，保证「注册新账号」测试幂等（不会撞 409 工号占用）。
 */
const e2eDbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'todo-e2e-')), 'db.json');

export default defineConfig({
	testDir: './tests/e2e',
	// 每个测试注册独立随机用户，数据天然隔离；仍串行跑，避免并发写同一份 JSON db
	fullyParallel: false,
	forbidOnly: !!process.env.CI,
	retries: process.env.CI ? 2 : 0,
	// 单 worker：避免端口冲突与 JSON 文件写竞争
	workers: 1,
	reporter: process.env.CI ? [['html'], ['line']] : [['html', { open: 'never' }]],
	timeout: 30_000,
	use: {
		baseURL: 'http://localhost:35173',
		trace: 'on-first-retry',
		screenshot: 'only-on-failure',
	},
	projects: [
		{
			name: 'chromium',
			use: { ...devices['Desktop Chrome'] },
		},
	],
	webServer: [
		{
			// 安全红线：REPO_MODE=json 是唯一可靠防线（server.ts selectRepo 选 JsonRepo、
			// app.ts schemaSelfCheck 直接短路，构造上不可能连生产库）。
			// ⚠️ --env-file 不覆盖进程环境已有变量，故关键变量在这里用 env 显式注入
			//（Playwright 注入的环境变量优先于 env 文件生效）。
			command: 'node --env-file=backend/local-test.env --import tsx backend/src/server.ts',
			port: 33391,
			reuseExistingServer: false,
			timeout: 60_000,
			env: {
				REPO_MODE: 'json',
				PORT: '33391',
				WX_APPID: '',
				WX_SECRET: '',
				DASHSCOPE_API_KEY: '',
				NODE_ENV: 'development',
				JWT_SECRET: 'e2e-test-secret-at-least-16-chars',
				TODO_DB_PATH: e2eDbPath,
				// 防御纵深：即便 shell 已导出生产连接串，也在子进程环境里清空
				//（配合 REPO_MODE=json 门禁，双保险不连生产）
				DATABASE_URL: '',
				DATABASE_URL_UNPOOLED: '',
				POSTGRES_URL_NON_POOLING: '',
			},
		},
		{
			// pnpm 未装进 PATH（corepack-only 环境），turbo 曾因此找不到 pnpm 二进制；
			// 用 corepack pnpm 稳妥解析（Playwright 在 Windows 上经 shell 启动命令）
			command: 'corepack pnpm --filter @todo/frontend run dev --port 35173 --strictPort',
			port: 35173,
			env: {
				BACKEND_PORT: '33391',
				VITE_GOAL_PLAN: process.env.E2E_GOAL_PLAN === 'on' ? 'on' : 'off',
			},
			reuseExistingServer: false,
			timeout: 60_000,
		},
	],
});
