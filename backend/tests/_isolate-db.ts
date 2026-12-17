/**
 * 测试隔离预加载（F-2b）。经 backend/package.json 的 test 脚本以 `--import ./tests/_isolate-db.ts`
 * 在每个测试文件之前加载：把 JsonRepo 的落盘路径重定向到 os.tmpdir() 下的临时文件，
 * 使「跑 backend 测试绝不改写开发者真实的 backend/data/db.json」。
 *
 * 机制：src/store.ts 的 resolveDbPath() 惰性读 process.env.TODO_DB_PATH；本预加载在 store.ts
 * 首次读写之前设置该变量，故所有走 JsonRepo/saveDb 的测试（persona-offline、daily-backflow 等）
 * 都自动写入临时库。未设置时 store.ts 回落默认 backend/data/db.json（生产/开发行为不变）。
 *
 * 每个测试文件由 node:test runner 跑在独立子进程（execArgv 携带本 --import 一并传播），
 * 用 process.pid 保证各子进程临时文件互不冲突。
 */
import os from 'node:os';
import path from 'node:path';

process.env.TODO_DB_PATH = path.join(os.tmpdir(), `todo-backend-test-${process.pid}.json`);
process.env.REPO_MODE = 'json';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'offline-test-secret-at-least-16-chars';
for (const name of ['DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'POSTGRES_URL_NON_POOLING']) {
	process.env[name] = '';
}
for (const name of ['VERCEL', 'WX_APPID', 'WX_SECRET', 'DASHSCOPE_API_KEY'])
	delete process.env[name];
