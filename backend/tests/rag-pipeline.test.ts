import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { hybridSearch } from '../src/ai/hybrid.js';
import { fetchRelevantContext } from '../src/ai/knowledge.js';
import {
	BoundedQuantizedCache,
	cosineInt8,
	hammingSimilarity,
	localRerank,
	MAX_QUANTIZED_CACHE_ENTRIES,
	quantizeRealVector,
	scoreSparseTfidfBm25,
} from '../src/ai/local-retrieval.js';
import { isAiKeyRequiredError, resolveRagProviderMode } from '../src/ai/rag-policy.js';
import { routeAndRewriteQuery } from '../src/ai/rag-router.js';
import { formatKnowledgeContext } from '../src/ai/rag-context.js';
import { rerank, rerankWithFallback } from '../src/ai/rerank.js';
import { KbRepo } from '../src/kb-repo.js';
import { PostgresRepo } from '../src/repo.js';
import { isolatedPostgres } from './helpers/postgres.js';

const execFileAsync = promisify(execFile);

test('rag-router applies clause-level negative guards and bypasses non-chat modes', () => {
	assert.equal(routeAndRewriteQuery('早上好').intent, 'skip_chitchat');
	assert.equal(routeAndRewriteQuery('早上好').shouldSkipSkills, true);
	assert.equal(routeAndRewriteQuery('把买牛奶标为完成').intent, 'skip_pure_crud');

	// Mixed turns must NEVER be skipped
	const mixed1 = routeAndRewriteQuery('早上好，帮我看看上周那个报销单的截止日期是什么时候？');
	assert.equal(mixed1.shouldRetrieveKb, true);
	assert.equal(mixed1.shouldSkipSkills, false);

	const mixed2 = routeAndRewriteQuery('把买牛奶标为完成，顺便问下我之前记的牛奶过敏偏好还在吗');
	assert.equal(mixed2.shouldRetrieveMemory, true);
	assert.equal(mixed2.shouldSkipSkills, false);

	const policyCrud = routeAndRewriteQuery('帮我建一个明天去上海出差订酒店的任务');
	assert.equal(policyCrud.shouldRetrieveKb, true);
	assert.equal(policyCrud.shouldRetrieveMemory, true);

	// Rank mode bypasses chitchat/CRUD skip even on short titles
	const rankMode = routeAndRewriteQuery('买牛奶；联系老王', { mode: 'rank' });
	assert.equal(rankMode.shouldRetrieveKb, true);
	assert.equal(rankMode.shouldSkipSkills, false);
});

test('rag-policy isolates BYOK empty key with ??, preserves fetch mocks in NODE_ENV=test, and propagates 402 AI_KEY_REQUIRED', async () => {
	const prevMode = process.env.AI_RAG_MODE;
	const prevLive = process.env.AI_LIVE_EMBED;
	const prevKey = process.env.DASHSCOPE_API_KEY;

	try {
		// --live without --send must throw
		assert.throws(() => resolveRagProviderMode({ live: true, send: false }), /--send/);

		// Key isolation: empty string apiKey must NOT fall back to DASHSCOPE_API_KEY!
		process.env.DASHSCOPE_API_KEY = 'sk-platform-should-not-leak';
		process.env.AI_RAG_MODE = 'live_dashscope';
		assert.throws(
			() => resolveRagProviderMode({ apiKey: '' }),
			(err: unknown) =>
				isAiKeyRequiredError(err) && (err as { status?: number }).status === 402,
		);

		// Strict live 402 propagates through hybridSearch, fetchRelevantContext, and rerankWithFallback
		await assert.rejects(
			hybridSearch('kb', { apiKey: '', userId: 'u1', query: '测试' }),
			(err: unknown) =>
				isAiKeyRequiredError(err) && (err as { status?: number }).status === 402,
		);
		await assert.rejects(
			fetchRelevantContext(
				{ count: async () => 1 } as unknown as KbRepo,
				'',
				'u1',
				'报销规定',
			),
			(err: unknown) =>
				isAiKeyRequiredError(err) && (err as { status?: number }).status === 402,
		);
		await assert.rejects(
			rerankWithFallback('', '报销', ['doc1']),
			(err: unknown) =>
				isAiKeyRequiredError(err) && (err as { status?: number }).status === 402,
		);

		// NODE_ENV=test does NOT block globalThis.fetch when apiKey is present and mode is unset
		delete process.env.AI_RAG_MODE;
		delete process.env.AI_LIVE_EMBED;
		assert.equal(process.env.NODE_ENV, 'test');
		const resolved = resolveRagProviderMode({ apiKey: 'sk-test-key' });
		assert.equal(resolved.mode, 'live_dashscope');
		assert.equal(resolved.strictLive, false);
	} finally {
		if (prevMode === undefined) delete process.env.AI_RAG_MODE;
		else process.env.AI_RAG_MODE = prevMode;
		if (prevLive === undefined) delete process.env.AI_LIVE_EMBED;
		else process.env.AI_LIVE_EMBED = prevLive;
		if (prevKey === undefined) delete process.env.DASHSCOPE_API_KEY;
		else process.env.DASHSCOPE_API_KEY = prevKey;
	}
});

test('BoundedQuantizedCache evicts LRU at 2048 and quantizeRealVector preserves cosine rank order', () => {
	const cache = new BoundedQuantizedCache(3);
	cache.set('k1', [1, 0, 0, 0]);
	cache.set('k2', [0, 1, 0, 0]);
	cache.set('k3', [0, 0, 1, 0]);
	assert.ok(cache.get('k1')); // refresh k1
	cache.set('k4', [0, 0, 0, 1]); // evicts k2
	assert.equal(cache.size, 3);
	assert.equal(cache.get('k2'), undefined);
	assert.ok(cache.get('k1'));
	assert.equal(MAX_QUANTIZED_CACHE_ENTRIES, 2048);

	const q = quantizeRealVector([0.9, 0.2, -0.5, 0.1]);
	const near = quantizeRealVector([0.85, 0.25, -0.45, 0.12]);
	const far = quantizeRealVector([-0.8, -0.1, 0.6, -0.2]);
	assert.ok(cosineInt8(q, near) > cosineInt8(q, far));
	assert.ok(hammingSimilarity(q.binary, near.binary) > hammingSimilarity(q.binary, far.binary));
});

test('sparse TF-IDF/BM25, localRerank, unanswerable noise gate, and rawQuery excerpt preservation work offline in PGlite', async () => {
	const prevMode = process.env.AI_RAG_MODE;
	const db = await isolatedPostgres();
	try {
		process.env.AI_RAG_MODE = 'offline_local';
		await db.pg.exec(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));
		const repo = new PostgresRepo();
		const user = await repo.createUser('rag-unit-user', 'offline');
		const kb = new KbRepo();
		const longContent = `${'星河项目的交付小组每周同步开发、设计和测试风险。'.repeat(16)}星河项目最终验收日期是2026年10月18日，验收负责人是林工。`;

		await kb.createBatch(user.id, [
			{
				title: '星河项目交付计划',
				content: longContent,
				source: 'note',
				sourceRef: 'xinghe-plan',
				contentHash: createHash('sha256').update(longContent).digest('hex'),
				embedding: null,
			},
			{
				title: '交通费报销规定',
				content: '员工应保存交通费票据。单笔交通费超过800元，需要部门负责人额外审批。',
				source: 'note',
				sourceRef: 'transport',
				contentHash: createHash('sha256').update('transport').digest('hex'),
				embedding: null,
			},
		]);

		const hits = await hybridSearch('kb', {
			apiKey: '',
			userId: user.id,
			query: '星河项目什么时候正式交付验收？',
		});
		assert.ok(hits.length >= 1);
		assert.equal(hits[0].sourceRef, 'xinghe-plan');

		// formatKnowledgeContext preserves rawQuery n-grams so tail evidence enters excerpt
		const ctx = formatKnowledgeContext(hits, '星河项目什么时候正式交付验收？');
		assert.match(ctx, /2026年10月18日/);

		// Unanswerable query returns 0 hits
		const noiseHits = await hybridSearch('kb', {
			apiKey: '',
			userId: user.id,
			query: '员工停车费报销标准是多少？',
		});
		assert.equal(noiseHits.length, 0);

		// localRerank ranks relevant doc first
		const perm = localRerank('交通费审批', [
			longContent,
			'单笔交通费超过800元需要部门负责人审批',
		]);
		assert.equal(perm[0], 1);
		assert.equal(await rerank('', 'query', []), null);

		// Sparse scorer direct sanity
		const sparse = scoreSparseTfidfBm25('林工验收', [
			{ id: 'a', content: longContent },
			{ id: 'b', content: '交通费报销规定' },
		]);
		assert.equal(sparse[0].id, 'a');
	} finally {
		if (prevMode === undefined) delete process.env.AI_RAG_MODE;
		else process.env.AI_RAG_MODE = prevMode;
		await db.close();
	}
});

test('eval-rag.ts fails fast on --live without --send', async () => {
	await assert.rejects(
		execFileAsync(process.execPath, ['--import', 'tsx', 'scripts/eval-rag.ts', '--live'], {
			cwd: new URL('..', import.meta.url),
		}),
	);
});
