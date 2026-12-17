import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { env } from '../src/env.js';
import { getQuotaLimits } from '../src/ai/quota.js';
import { canCreatePlan, canExecutePlans, canQueryPlans } from '../src/plans/routes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function main() {
	const checkDb = process.argv.includes('--check-db');
	const schemaPath = path.join(__dirname, '..', 'schema.sql');
	const schemaText = fs.readFileSync(schemaPath, 'utf8');
	const tableCount = (schemaText.match(/CREATE TABLE IF NOT EXISTS\s+/gi) ?? []).length;
	const indexCount = (schemaText.match(/CREATE INDEX IF NOT EXISTS\s+/gi) ?? []).length;

	const limits = getQuotaLimits();
	const warnings: string[] = [];
	if (!env.JWT_SECRET) warnings.push('JWT_SECRET 未设置（生产环境将被拒绝启动）');
	if (!env.AI_KEY_ENCRYPTION_SECRET)
		warnings.push('AI_KEY_ENCRYPTION_SECRET 未设置（用户自带 API Key 无法加密保存）');
	if (env.AI_SHARED_KEY_FALLBACK === 'on' && !env.DASHSCOPE_API_KEY)
		warnings.push('已开启 AI_SHARED_KEY_FALLBACK=on 但缺少 DASHSCOPE_API_KEY');
	if (!env.WX_APPID || !env.WX_SECRET)
		warnings.push('WX_APPID / WX_SECRET 未设置（微信登录与微信内容安全审核处于未配置状态）');
	if (env.CONTENT_SECURITY_FAIL_MODE !== 'closed')
		warnings.push('CONTENT_SECURITY_FAIL_MODE 未设为 closed（内容安全接口故障时将放行并告警）');

	const strict = process.argv.includes('--strict') || env.NODE_ENV === 'production';
	const ok = !strict || warnings.length === 0;
	const report: Record<string, unknown> = {
		ok,
		strict,
		checkedAt: new Date().toISOString(),
		schema: { tableCount, indexCount },
		planSwitches: {
			canQueryPlans: canQueryPlans(),
			canExecutePlans: canExecutePlans(),
			canCreateGoalPlan: canCreatePlan('goal').ok,
			canCreateWeeklyPlan: canCreatePlan('weekly_legacy').ok,
		},
		quotaLimits: limits,
		warnings,
	};

	if (checkDb) {
		const url =
			process.env.POSTGRES_URL_NON_POOLING ??
			process.env.DATABASE_URL_UNPOOLED ??
			process.env.DATABASE_URL;
		if (!url) {
			throw new Error('--check-db 需要配置数据库连接串');
		}
		const pool = new pg.Pool({ connectionString: url, max: 4 });
		try {
			const [ping, ext, tables, checkpoints] = await Promise.all([
				pool.query('SELECT 1 AS ok'),
				pool.query("SELECT extname FROM pg_extension WHERE extname = 'vector'"),
				pool.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'"),
				pool.query(
					"SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'agent_runtime' AND tablename = 'checkpoints'",
				),
			]);
			report.dbCheck = {
				poolConcurrentOk: ping.rows[0]?.ok === 1,
				pgvectorEnabled: ext.rows.length === 1,
				publicTables: tables.rows[0]?.n ?? 0,
				checkpointsReady: (checkpoints.rows[0]?.n ?? 0) === 1,
			};
		} finally {
			await pool.end();
		}
	}

	console.log(JSON.stringify(report, null, 2));
	if (!ok) {
		process.exitCode = 1;
	}
}

void main();
