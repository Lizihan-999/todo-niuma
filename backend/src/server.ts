import { createApp, type RepoKind } from './app.js';
import { env } from './env.js';
import { getDatabaseUrl } from './db.js';
import { JsonRepo, PostgresRepo, type TodoRepo } from './repo.js';
import { loadDb, saveDb } from './store.js';

// 任务 #79：PORT 校验移入 env.ts（Zod coerce + int + 1..65535，非法值按同款文案 exit(1)）；
// 此处 env.PORT 已保证是合法整数，未设置时回落既有默认 3301
const PORT = env.PORT ?? 3301;

/**
 * 本地开发入口的仓储选择（任务 #56：修复生产地雷）。
 *
 * 与 Vercel 入口 app.ts 的 createDefaultRepo **对齐**——补上此前缺失的 REPO_MODE=json 逃生门。
 * 修复前本处仅按 `getDatabaseUrl() ? PostgresRepo : JsonRepo` 二选一、完全不读 REPO_MODE，
 * 而 dev 脚本会经 `--env-file=.env` 加载 backend/.env 里的**生产** DATABASE_URL
 * （host <prod-neon-host> / db <prod-db>）→ 本地一起后端就连生产、任何写落生产。
 *
 * 判定顺序（复刻 createDefaultRepo 的核心分支，见 app.ts:108）：
 *   1. REPO_MODE=json 显式指定 → JsonRepo（本地/调试逃生门，构造上不可能连生产）；
 *   2. 否则有云库连接串（与 getSql 同款优先级，避免变量名分叉）→ PostgresRepo；
 *   3. 否则 → JsonRepo 本地兜底。
 *
 * 兼容性红线：**REPO_MODE 未设时行为与修复前逐字不变**（有 DATABASE_URL 仍 PostgresRepo、
 * 无连接串仍 JsonRepo），杜绝 dev/prod 回归。
 *
 * 注：app.ts createDefaultRepo 还有「生产无连接串 → 拒服仓储(503)」分支（createRefuseRepo，未导出）。
 * 该分支只在 isProductionRuntime()（NODE_ENV=production 或 VERCEL=1）下触发，属 Vercel 入口职责；
 * server.ts 是本地开发入口、NODE_ENV 非 production，故此处保留 JsonRepo 兜底、不引入拒服分支，
 * 以确保本地默认行为零变化。安全逃生门由 REPO_MODE=json（selectRepo 与 app.ts schemaSelfCheck 均认它）提供。
 */
function selectRepo(): { repo: TodoRepo; kind: RepoKind } {
	if (env.REPO_MODE === 'json') {
		return { repo: new JsonRepo(), kind: 'json' };
	}
	if (getDatabaseUrl()) {
		return { repo: new PostgresRepo(), kind: 'postgres' };
	}
	return { repo: new JsonRepo(), kind: 'json' };
}

const { repo, kind: repoKind } = selectRepo();
console.log(
	`[backend] storage: ${repoKind === 'postgres' ? 'Neon Postgres' : 'JSON file (local fallback)'}`,
);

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
