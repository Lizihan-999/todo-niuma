import { neonConfig } from '@neondatabase/serverless';
import pg from 'pg';

const pools = new Map<string, pg.Pool>();
let installed = false;

/**
 * Determine whether a PostgreSQL connection string should use Neon's HTTP
 * `/sql` endpoint (for `*.neon.tech`, test `*.invalid` stubs, or explicit override)
 * rather than direct TCP `pg.Pool`.
 */
export function shouldUseNeonHttp(connStr: string): boolean {
	if (!connStr) return true;
	const mode = (process.env.PG_TRANSPORT ?? '').trim().toLowerCase();
	if (mode === 'neon-http') return true;
	if (mode === 'tcp') return false;
	try {
		const { hostname } = new URL(connStr);
		return /\.neon\.tech$/i.test(hostname) || /\.invalid$/i.test(hostname);
	} catch {
		return true;
	}
}

function getOrCreateTcpPool(connStr: string): pg.Pool {
	const existing = pools.get(connStr);
	if (existing && !(existing as unknown as { ended?: boolean }).ended) {
		return existing;
	}
	const pool = new pg.Pool({
		connectionString: connStr,
		max: 5,
		idleTimeoutMillis: 2_000,
		connectionTimeoutMillis: 5_000,
		allowExitOnIdle: true,
	});
	pool.on('error', (err) => {
		console.error(
			'[pg-tcp-bridge] idle client error:',
			err instanceof Error ? err.message : err,
		);
	});
	pools.set(connStr, pool);
	return pool;
}

const rawTextTypes = {
	getTypeParser: () => (val: string) => val,
};

async function executeTcpQuery(connStr: string, bodyText: string): Promise<Response> {
	const parsed = JSON.parse(bodyText) as { query?: string; params?: unknown[] };
	if (typeof parsed.query !== 'string') {
		return Response.json({ message: 'Invalid SQL payload' }, { status: 400 });
	}
	const pool = getOrCreateTcpPool(connStr);
	try {
		const result = await pool.query({
			text: parsed.query,
			values: parsed.params ?? [],
			rowMode: 'array',
			types: rawTextTypes,
		} as unknown as pg.QueryArrayConfig);
		return Response.json({
			rows: result.rows,
			fields: result.fields,
			command: result.command,
			rowCount: result.rowCount ?? result.rows.length,
		});
	} catch (err) {
		const e = err as { message?: string; code?: string; detail?: string };
		return Response.json(
			{ message: e.message ?? String(err), code: e.code, detail: e.detail },
			{ status: 400 },
		);
	}
}

/**
 * Route `@neondatabase/serverless` `neon(url)` queries through `pg.Pool` when
 * pointed at standard TCP PostgreSQL (local/Docker/RDS/CloudBase) while keeping
 * `*.neon.tech` and `*.invalid` test transports on the native HTTP fetch path.
 */
export function installNeonTcpBridge(): void {
	if (installed) return;
	installed = true;
	const prevFetch = neonConfig.fetchFunction;
	neonConfig.fetchFunction = async (
		input: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1],
	) => {
		const connStr = new Headers(init?.headers).get('Neon-Connection-String') ?? '';
		if (shouldUseNeonHttp(connStr)) {
			return prevFetch ? prevFetch(input, init) : globalThis.fetch(input, init);
		}
		return executeTcpQuery(connStr, String(init?.body ?? '{}'));
	};
}

/** Close all cached TCP bridge pools so CLI migration scripts exit cleanly. */
export async function closeNeonTcpPools(): Promise<void> {
	const active = [...pools.values()];
	pools.clear();
	await Promise.all(active.map((p) => p.end().catch(() => undefined)));
}
