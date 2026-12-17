import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { neonConfig } from '@neondatabase/serverless';
import { env } from '../../src/env.js';

/** Test-only transport: real Neon parameter generation, real embedded PostgreSQL SQL execution.
 * No socket/HTTP connection to a database is ever opened. Each test file is a separate process.
 */
export async function isolatedPostgres() {
	const pg = await PGlite.create({ extensions: { vector } });
	const originalFetch = neonConfig.fetchFunction;
	const url = 'postgresql://offline:offline@offline.invalid/offline';
	const keys = ['POSTGRES_URL_NON_POOLING', 'DATABASE_URL_UNPOOLED', 'DATABASE_URL'] as const;
	const previous = keys.map((key) => [key, process.env[key], env[key]] as const);
	for (const key of keys) {
		process.env[key] = url;
		env[key] = url;
	}
	const statements: string[] = [];
	// Neon expects raw text cells and applies its own OID parsers. Preserve every PG type,
	// including arrays/JSON/timestamps, without a second serialization approximation.
	const typeRows = await pg.query<{ oid: number }>('SELECT oid FROM pg_type');
	const parsers = Object.fromEntries(
		typeRows.rows.map(({ oid }) => [oid, (value: string) => value]),
	);
	neonConfig.fetchFunction = async (
		_url: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1],
	) => {
		assert.equal(new Headers(init?.headers).get('Neon-Connection-String'), url);
		const body = JSON.parse(String(init?.body)) as { query: string; params: unknown[] };
		assert.equal(
			typeof body.query,
			'string',
			'only single parameterized queries are supported',
		);
		statements.push(body.query);
		try {
			const result = await pg.query(body.query, body.params, { rowMode: 'array', parsers });
			return Response.json({ ...result, rowCount: result.rowCount ?? result.rows.length });
		} catch (error) {
			const err = error as { message: string; code?: string; detail?: string };
			return Response.json(
				{ message: err.message, code: err.code, detail: err.detail },
				{ status: 400 },
			);
		}
	};
	return {
		pg,
		statements,
		async close() {
			neonConfig.fetchFunction = originalFetch;
			for (const [key, processValue, parsedValue] of previous) {
				if (processValue === undefined) delete process.env[key];
				else process.env[key] = processValue;
				env[key] = parsedValue;
			}
			await pg.close();
		},
	};
}
