/**
 * Synthetic Chinese RAG evaluation (offline PGlite by default, explicit --live --send for DashScope).
 * Offline: npx tsx backend/scripts/eval-rag.ts --offline [--holdout]
 * Live:    npx tsx backend/scripts/eval-rag.ts --live --send [--holdout]
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

interface SampleDocument {
	id: string;
	title: string;
	lead: string;
	repeat: number;
	tail: string;
}

interface SampleQuery {
	query: string;
	expectedId: string | null;
	evidence: string | null;
}

interface SampleFixture {
	version: string;
	documents: SampleDocument[];
	queries: SampleQuery[];
}

function percentile(values: number[], ratio: number): number {
	const sorted = [...values].sort((a, b) => a - b);
	return Math.round(sorted[Math.max(0, Math.ceil(sorted.length * ratio) - 1)] ?? 0);
}

const liveFlag = process.argv.includes('--live');
const sendFlag = process.argv.includes('--send');
const offlineFlag = process.argv.includes('--offline');
const isLive = liveFlag && !offlineFlag;

if (liveFlag && !sendFlag && !offlineFlag) {
	console.error(
		'[eval-rag] Error: --live requires explicit --send flag to invoke DashScope API.',
	);
	process.exit(1);
}

// A real database URL from an env file must never be consumed by this evaluation.
for (const name of ['DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'POSTGRES_URL_NON_POOLING']) {
	delete process.env[name];
}
process.env.NODE_ENV = 'test';
process.env.REPO_MODE = 'json';

const { resolveRagProviderMode } = await import('../src/ai/rag-policy.js');
const policy = resolveRagProviderMode({
	live: isLive ? true : false,
	send: sendFlag,
	apiKey: isLive ? process.env.DASHSCOPE_API_KEY : undefined,
});
const key = isLive ? (process.env.DASHSCOPE_API_KEY ?? '') : '';

const { isolatedPostgres } = await import('../tests/helpers/postgres.js');
const { PostgresRepo } = await import('../src/repo.js');
const { KbRepo } = await import('../src/kb-repo.js');
const { embed } = await import('../src/ai/client.js');
const { hybridSearch } = await import('../src/ai/hybrid.js');
const { formatKnowledgeContext, selectRelevantExcerpt } = await import('../src/ai/rag-context.js');

const holdout = process.argv.includes('--holdout');
const fixturePath = new URL('../../docs/evals/rag-sample.json', import.meta.url);
const queryPath = new URL('../../docs/evals/rag-holdout-queries.json', import.meta.url);
const resultPath = new URL(
	holdout
		? '../../docs/evals/rag-holdout-results.json'
		: '../../docs/evals/rag-sample-results.json',
	import.meta.url,
);
const schemaPath = new URL('../schema.sql', import.meta.url);
const fixture = JSON.parse(await readFile(fixturePath, 'utf8')) as SampleFixture;
if (holdout) {
	const separate = JSON.parse(await readFile(queryPath, 'utf8')) as Pick<
		SampleFixture,
		'version' | 'queries'
	>;
	fixture.version = separate.version;
	fixture.queries = separate.queries;
}
const db = await isolatedPostgres();
const originalFetch = globalThis.fetch;
let queryEmbeddingCalls = 0;
let rerankApiCalls = 0;
const rerankStatuses: number[] = [];

try {
	await db.pg.exec(await readFile(schemaPath, 'utf8'));
	const user = await new PostgresRepo().createUser('rag-eval-user', 'offline-hash');
	const contents = fixture.documents.map((doc) => doc.lead.repeat(doc.repeat) + doc.tail);
	assert.ok(contents.every((content) => content.length <= 2000));
	const vectors: Array<number[] | null> =
		policy.mode === 'live_dashscope' ? await embed(key, contents) : contents.map(() => null);
	const kb = new KbRepo();
	const inserted = await kb.createBatch(
		user.id,
		fixture.documents.map((doc, index) => ({
			title: doc.title,
			content: contents[index],
			source: 'note' as const,
			sourceRef: `rag-eval:${doc.id}`,
			contentHash: createHash('sha256').update(contents[index]).digest('hex'),
			embedding: vectors[index],
		})),
	);
	assert.equal(inserted.items.length, fixture.documents.length);

	globalThis.fetch = async (input, init) => {
		const url = String(input);
		if (url.endsWith('/embeddings')) queryEmbeddingCalls += 1;
		if (url.includes('/rerank/')) rerankApiCalls += 1;
		const response = await originalFetch(input, init);
		if (url.includes('/rerank/')) rerankStatuses.push(response.status);
		return response;
	};

	const cases = [];
	for (const sample of fixture.queries) {
		const started = performance.now();
		const hits = await hybridSearch('kb', {
			apiKey: key,
			userId: user.id,
			query: sample.query,
			live: isLive,
			send: sendFlag,
		});
		const latencyMs = Math.round(performance.now() - started);
		const retrievedIds = hits.map((hit) => hit.sourceRef?.replace(/^rag-eval:/, '') ?? null);
		const expectedIndex =
			sample.expectedId === null ? -1 : retrievedIds.indexOf(sample.expectedId);
		const expectedHit = expectedIndex < 0 ? undefined : hits[expectedIndex];
		const oldExcerpt = expectedHit
			? `${expectedHit.title ? `${expectedHit.title}：` : ''}${expectedHit.content}`.slice(
					0,
					300,
				)
			: '';
		const newExcerpt = expectedHit
			? selectRelevantExcerpt(expectedHit.content, sample.query)
			: '';
		const context = formatKnowledgeContext(hits, sample.query);
		cases.push({
			query: sample.query,
			expectedId: sample.expectedId,
			retrievedIds,
			recallAt4: expectedIndex >= 0,
			oldEvidenceInContext: sample.evidence !== null && oldExcerpt.includes(sample.evidence),
			newEvidenceInContext: sample.evidence !== null && newExcerpt.includes(sample.evidence),
			sourceNumbered:
				expectedIndex >= 0 &&
				context.includes(`[资料${expectedIndex + 1}]`) &&
				context.includes(`rag-eval:${sample.expectedId}`),
			latencyMs,
		});
	}

	const answerable = cases.filter((item) => item.expectedId !== null);
	const noAnswer = cases.filter((item) => item.expectedId === null);
	const unanswerableWithHitsCount = noAnswer.filter(
		(item) => item.retrievedIds.length > 0,
	).length;
	const recallCount = answerable.filter((item) => item.recallAt4).length;

	const summary = {
		mode: policy.mode,
		fixtureVersion: fixture.version,
		storage: 'PGlite in memory',
		embeddingModel:
			policy.mode === 'live_dashscope'
				? (process.env.AI_EMBED_MODEL ?? 'text-embedding-v4')
				: 'offline_sparse_bm25',
		rerankModel:
			policy.mode === 'live_dashscope'
				? (process.env.AI_RERANK_MODEL ?? 'gte-rerank-v2')
				: 'offline_local_rerank',
		documents: fixture.documents.length,
		answerableQueries: answerable.length,
		unanswerableQueries: noAnswer.length,
		recallAt4: `${recallCount}/${answerable.length}`,
		oldEvidenceInContext: `${answerable.filter((item) => item.oldEvidenceInContext).length}/${answerable.length}`,
		newEvidenceInContext: `${answerable.filter((item) => item.newEvidenceInContext).length}/${answerable.length}`,
		sourceNumbered: `${answerable.filter((item) => item.sourceNumbered).length}/${answerable.length}`,
		unanswerableWithHits: `${unanswerableWithHitsCount}/${noAnswer.length}`,
		latencyP50Ms: percentile(
			cases.map((item) => item.latencyMs),
			0.5,
		),
		latencyP95Ms: percentile(
			cases.map((item) => item.latencyMs),
			0.95,
		),
		seedEmbeddingBatches:
			policy.mode === 'live_dashscope' ? Math.ceil(fixture.documents.length / 10) : 0,
		queryEmbeddingCalls,
		apiCalls: queryEmbeddingCalls + rerankApiCalls,
		rerankHttpStatuses: Object.fromEntries(
			[...new Set(rerankStatuses)].map((status) => [
				status,
				rerankStatuses.filter((s) => s === status).length,
			]),
		),
	};
	await writeFile(resultPath, `${JSON.stringify({ summary, cases }, null, '\t')}\n`, 'utf8');
	console.log(JSON.stringify(summary, null, 2));
	for (const item of cases.filter(
		(item) => item.expectedId !== null && (!item.recallAt4 || !item.newEvidenceInContext),
	)) {
		console.log(
			JSON.stringify({
				failure: item.query,
				expected: item.expectedId,
				retrieved: item.retrievedIds,
			}),
		);
	}
	if (unanswerableWithHitsCount > 0) {
		console.error(
			`[eval-rag] Gate failed: unanswerableWithHits=${unanswerableWithHitsCount}/${noAnswer.length} (expected 0)`,
		);
		process.exitCode = 1;
	}
	if (policy.mode === 'offline_local' && summary.apiCalls > 0) {
		console.error(`[eval-rag] Gate failed: offline mode made ${summary.apiCalls} API calls`);
		process.exitCode = 1;
	}
} finally {
	globalThis.fetch = originalFetch;
	await db.close();
}
