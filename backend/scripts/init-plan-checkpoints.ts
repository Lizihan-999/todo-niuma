import pg from 'pg';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';

const url =
	process.env.PLAN_TEST_DATABASE_URL ??
	process.env.POSTGRES_URL_NON_POOLING ??
	process.env.DATABASE_URL_UNPOOLED ??
	process.env.DATABASE_URL;
if (!url) throw new Error('缺少 PostgreSQL 连接串');
const target = new URL(url);
const local =
	['localhost', '127.0.0.1'].includes(target.hostname) ||
	(process.env.PLAN_TEST_DATABASE_URL !== undefined && process.env.PLAN_TEST_DB_CONFIRM === '1');
if (!local && process.env.MIGRATE_ALLOW_PROD !== '1') {
	throw new Error('检查点迁移需要 MIGRATE_ALLOW_PROD=1；目标库未写入');
}

const pool = new pg.Pool({ connectionString: url, max: 2 });
try {
	await pool.query('CREATE SCHEMA IF NOT EXISTS agent_runtime');
	const saver = new PostgresSaver(pool, undefined, { schema: 'agent_runtime' });
	await saver.setup();
	console.log(
		`[plan-checkpoints] agent_runtime 已就绪：${target.hostname}/${target.pathname.slice(1)}`,
	);
} finally {
	await pool.end();
}
