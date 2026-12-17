import assert from 'node:assert/strict';
import test from 'node:test';
import { JsonRepo } from '../src/repo.js';
import { db, loadDb } from '../src/store.js';
import type { Task } from '@todo/shared';

test('JSON tasks, tags, daily writes and counts are isolated and ownership survives reload', async () => {
	db.tasks = [];
	db.tags = [];
	db.users = [];
	const repo = new JsonRepo();
	const a = await repo.createUser('owner-a', 'hash-a');
	const b = await repo.createUser('owner-b', 'hash-b');
	const now = new Date().toISOString();
	const task: Task = {
		id: 'private-task',
		title: 'private',
		completed: false,
		priority: 'medium',
		tagIds: ['a-tag'],
		recurrence: 'daily',
		createdAt: now,
		updatedAt: now,
	};
	await repo.createTag(a.id, { id: 'a-tag', name: 'same-name', createdAt: now });
	assert.equal(
		(await repo.createTag(b.id, { id: 'b-tag', name: 'same-name', createdAt: now })).duplicate,
		false,
	);
	await repo.createTasks(a.id, [task]);
	assert.deepEqual(await repo.listTasks(b.id), []);
	assert.deepEqual(
		(await repo.listTags(b.id)).map((t) => t.id),
		['b-tag'],
	);
	assert.equal(await repo.updateTask(b.id, task.id, { title: 'attack' }), null);
	assert.equal(await repo.deleteTask(b.id, task.id), false);
	assert.equal((await repo.setDailyCompletion(b.id, task.id, true)).status, 'not_found');
	assert.equal((await repo.updateTag(b.id, 'a-tag', { name: 'attack' })).tag, undefined);
	assert.equal(await repo.deleteTag(b.id, 'a-tag'), false);
	assert.equal((await repo.setDailyCompletion(a.id, task.id, true)).status, 'ok');
	assert.equal(await repo.countRecentCompletions(b.id, '2000-01-01'), 0);
	assert.equal(await repo.countRecentCompletions(a.id, '2000-01-01'), 1);
	loadDb();
	const restarted = new JsonRepo();
	assert.equal((await restarted.findUserByUsername('owner-a'))?.id, a.id);
	assert.equal((await restarted.listTasks(a.id)).length, 1);
	assert.deepEqual(await restarted.listTasks(b.id), []);
	assert.equal('userId' in (await restarted.listTasks(a.id))[0], false);
	assert.equal('userId' in (await restarted.listTags(a.id))[0], false);
	db.tasks.push({ ...task, id: 'legacy', tagIds: [] });
	assert.equal((await restarted.listTasks(a.id)).length, 1);
	assert.equal((await restarted.listTasks('local'))[0].id, 'legacy');
	await restarted.deleteTag(a.id, 'a-tag');
	assert.deepEqual((await restarted.listTasks(a.id))[0].tagIds, []);
	assert.equal((await restarted.listTags(b.id)).length, 1);
});
