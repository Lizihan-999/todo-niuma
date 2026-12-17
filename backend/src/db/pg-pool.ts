import pg from 'pg';
import { getDatabaseUrl } from '../db.js';

let pool: pg.Pool | undefined;
let poolUrl: string | undefined;
let testOverridePool: pg.Pool | undefined;

/** Test-only seam: redirect runtimePool() to a PGlite pg.Pool adapter; restore with undefined in finally. */
export function setRuntimePoolForTests(testPool?: pg.Pool): void {
	testOverridePool = testPool;
}

/** Shared transactional pool for checkpoint and business effect writes. */
export function runtimePool(): pg.Pool {
	if (testOverridePool) return testOverridePool;
	const url = getDatabaseUrl();
	if (!url) throw Object.assign(new Error('此功能需要 PostgreSQL'), { status: 503 });
	const ended = pool ? Boolean((pool as unknown as { ended?: boolean }).ended) : false;
	if (!pool || ended || poolUrl !== url) {
		pool = new pg.Pool({
			connectionString: url,
			max: 3,
			idleTimeoutMillis: 20_000,
			connectionTimeoutMillis: 5_000,
			statement_timeout: 15_000,
			query_timeout: 20_000,
		});
		poolUrl = url;
		pool.on('error', (err) => {
			console.error('[pg-pool] idle client error:', err instanceof Error ? err.message : err);
		});
	}
	return pool;
}
