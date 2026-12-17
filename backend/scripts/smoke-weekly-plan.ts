import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { TodoRepo } from '../src/repo.js';

const url = process.env.PLAN_TEST_DATABASE_URL;
if (!url || process.env.PLAN_TEST_DB_CONFIRM !== '1' || !/test/i.test(new URL(url).pathname)) {
	throw new Error(
		'真实模型冒烟验收只允许显式配置含 test 库的 PLAN_TEST_DATABASE_URL 与 PLAN_TEST_DB_CONFIRM=1',
	);
}
process.env.DATABASE_URL = url;
process.env.DATABASE_URL_UNPOOLED = url;
process.env.POSTGRES_URL_NON_POOLING = url;

const [{ PlanRepo }, { PlanService }] = await Promise.all([
	import('../src/plans/repo.js'),
	import('../src/plans/service.js'),
]);
const pool = new pg.Pool({ connectionString: url, max: 3 });
const userId = randomUUID();
const todo = {
	listTasks: async () => [],
	getEncryptedAiKey: async () => null,
} as unknown as TodoRepo;
try {
	await pool.query('INSERT INTO users (id,username,password_hash) VALUES ($1,$2,$3)', [
		userId,
		`plan-smoke-${userId}`,
		'test',
	]);
	const service = new PlanService(todo, new PlanRepo(pool));
	const runId = randomUUID();
	const draft = await service.start(userId, {
		runId,
		goal: '本周准备一次 TypeScript 后端工程师面试，每天安排一项可以完成的练习',
	});
	if (draft.status !== 'awaiting_approval' || !draft.draft?.length) {
		throw new Error(`草稿失败：${draft.errorCode ?? draft.status} ${draft.errorMessage ?? ''}`);
	}
	const items = draft.draft.map((item, index) => ({
		id: item.id,
		selected: index < 2,
		title: item.title,
		priority: item.priority,
		dueDate: item.dueDate,
	}));
	const done = await service.decide(userId, runId, 'approve', items);
	if (done.status !== 'completed' || done.createdTaskIds.length !== Math.min(2, items.length)) {
		throw new Error(`创建失败：${done.errorCode ?? done.status} ${done.errorMessage ?? ''}`);
	}
	console.log(
		JSON.stringify({
			status: done.status,
			draftCount: draft.draft.length,
			createdCount: done.createdTaskIds.length,
		}),
	);
} finally {
	await pool.query('DELETE FROM users WHERE id=$1', [userId]);
	await pool.end();
}
