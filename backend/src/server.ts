import { createApp } from './app.js';
import { getDatabaseUrl } from './db.js';
import { JsonRepo, PostgresRepo } from './repo.js';
import { loadDb, saveDb } from './store.js';

const rawPort = process.env.PORT ?? '3301';
const PORT = Number(rawPort);

// 端口校验：非整数或不在 1..65535 → 明确报错退出，避免 listen 崩溃
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
	console.error(`[backend] 非法的 PORT 环境变量："${rawPort}"，必须是 1-65535 之间的整数`);
	process.exit(1);
}

// 有云库连接串（与 getSql 同款优先级）→ Postgres 仓储；否则本地 JSON 文件兜底（仅本地开发）
const repo = getDatabaseUrl() ? new PostgresRepo() : new JsonRepo();
const repoKind: 'postgres' | 'json' = repo instanceof PostgresRepo ? 'postgres' : 'json';
console.log(`[backend] storage: ${repoKind === 'postgres' ? 'Neon Postgres' : 'JSON file (local fallback)'}`);

if (repo instanceof JsonRepo) {
	// 启动时先把持久化数据读入内存；
	// 若发生坏数据恢复/畸形清洗，立即把干净数据落盘，覆盖损坏文件
	if (loadDb()) {
		saveDb().catch((err) => console.error('[store] 重建空库落盘失败:', err));
	}
}

const app = createApp(repo, repoKind);

app.listen(PORT, () => {
	console.log(`[backend] todo api listening on http://localhost:${PORT}`);
});
