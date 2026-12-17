import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

test('additive goal migration preserves an existing weekly row and is repeatable', async () => {
	const db = new PGlite();
	try {
		await db.exec('CREATE TABLE plan_runs (id UUID PRIMARY KEY, week_start TEXT NOT NULL)');
		await db.exec(
			"INSERT INTO plan_runs (id,week_start) VALUES ('00000000-0000-4000-8000-000000000001','2026-09-25')",
		);
		const schema = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
		const statements = [...schema.matchAll(/ALTER TABLE plan_runs [^;]+;/g)].map(
			([statement]) => statement,
		);
		assert.equal(statements.length, 4);
		for (let attempt = 0; attempt < 2; attempt += 1)
			for (const statement of statements) await db.exec(statement);
		const { rows } = await db.query<{
			kind: string;
			week_start: string;
			target_date: string | null;
			draft_version: number;
		}>('SELECT kind,week_start,target_date,draft_version FROM plan_runs');
		assert.deepEqual(rows, [
			{
				kind: 'weekly_legacy',
				week_start: '2026-09-25',
				target_date: null,
				draft_version: 1,
			},
		]);
		const columns = await db.query<{ is_nullable: string }>(
			"SELECT is_nullable FROM information_schema.columns WHERE table_name='plan_runs' AND column_name='week_start'",
		);
		assert.equal(columns.rows[0].is_nullable, 'YES');
	} finally {
		await db.close();
	}
});
