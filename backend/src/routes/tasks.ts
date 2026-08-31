import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { Priority, SortOrder, Task, TaskSortKey } from '@todo/shared';
import { readBody } from '../http.js';
import type { TaskUpdateFields, TodoRepo } from '../repo.js';
import {
	checkDescription,
	checkDueDate,
	checkPriority,
	checkTagIds,
	checkTitle,
	combineErrors,
} from '../validate.js';

const PRIORITY_RANK: Record<Priority, number> = { low: 1, medium: 2, high: 3 };
const SORT_KEYS: readonly TaskSortKey[] = ['dueDate', 'priority', 'createdAt'];

/** 鉴权后由 requireAuth 挂真实 userId；'local' 仅作防御性兜底 */
function requestUserId(req: Request): string {
	return (req as unknown as { userId?: string }).userId ?? 'local';
}

/** Express 5 参数类型收窄为单值字符串 */
function routeId(req: Request): string {
	return req.params.id as string;
}

/**
 * 集中单一的排序规则：
 * - priority：high=3 / medium=2 / low=1
 * - dueDate：无 dueDate 的任务统一排末尾（不受 asc / desc 影响）
 * - createdAt：ISO 字符串字典序
 */
function compareTasks(a: Task, b: Task, sortBy: TaskSortKey, order: SortOrder): number {
	const direction = order === 'desc' ? -1 : 1;

	if (sortBy === 'dueDate') {
		if (a.dueDate === undefined && b.dueDate === undefined) return 0;
		if (a.dueDate === undefined) return 1; // 无 dueDate 恒排末尾
		if (b.dueDate === undefined) return -1;
		return a.dueDate.localeCompare(b.dueDate) * direction;
	}

	if (sortBy === 'priority') {
		return (PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]) * direction;
	}

	return a.createdAt.localeCompare(b.createdAt) * direction;
}

export function createTasksRouter(repo: TodoRepo): Router {
	const router = Router();

	// GET /api/tasks?tagId=&completed=true|false&sortBy=&order=
	router.get('/', async (req: Request, res: Response) => {
		const userId = requestUserId(req);
		const { tagId, completed, sortBy, order } = req.query;
		let tasks = await repo.listTasks(userId);

		if (typeof tagId === 'string' && tagId !== '') {
			tasks = tasks.filter((task) => task.tagIds.includes(tagId));
		}
		if (completed === 'true' || completed === 'false') {
			const wanted = completed === 'true';
			tasks = tasks.filter((task) => task.completed === wanted);
		}

		const sortKey: TaskSortKey = SORT_KEYS.includes(sortBy as TaskSortKey)
			? (sortBy as TaskSortKey)
			: 'createdAt';
		const sortOrder: SortOrder = order === 'desc' ? 'desc' : 'asc';

		tasks.sort((a, b) => compareTasks(a, b, sortKey, sortOrder));
		res.json(tasks);
	});

	// POST /api/tasks
	router.post('/', async (req: Request, res: Response) => {
		const userId = requestUserId(req);
		const body = readBody(req);

		const error = combineErrors([
			checkTitle(body.title),
			body.description !== undefined ? checkDescription(body.description) : null,
			body.priority !== undefined ? checkPriority(body.priority) : null,
			body.dueDate !== undefined ? checkDueDate(body.dueDate) : null,
			body.tagIds !== undefined ? checkTagIds(body.tagIds, await repo.listTags(userId)) : null,
		]);
		if (error) {
			res.status(400).json({ error });
			return;
		}

		const now = new Date().toISOString();
		const task: Task = {
			id: randomUUID(),
			title: body.title as string,
			completed: false,
			priority: (body.priority as Priority | undefined) ?? 'medium',
			tagIds: [...((body.tagIds as string[] | undefined) ?? [])],
			createdAt: now,
			updatedAt: now,
		};
		if (body.description !== undefined) task.description = body.description as string;
		if (body.dueDate !== undefined) task.dueDate = body.dueDate as string;

		await repo.createTask(userId, task);
		res.status(201).json(task);
	});

	// PATCH /api/tasks/:id —— 部分更新，description / dueDate 传 null 时清除
	router.patch('/:id', async (req: Request, res: Response) => {
		const userId = requestUserId(req);
		const id = routeId(req);
		const task = (await repo.listTasks(userId)).find((t) => t.id === id);
		if (!task) {
			res.status(404).json({ error: `task not found: ${id}` });
			return;
		}

		const body = readBody(req);
		const error = combineErrors([
			'title' in body ? checkTitle(body.title) : null,
			// description 允许 null（清除），此时跳过字符串校验
			'description' in body && body.description !== null ? checkDescription(body.description) : null,
			'completed' in body && typeof body.completed !== 'boolean'
				? 'completed must be a boolean'
				: null,
			'priority' in body ? checkPriority(body.priority) : null,
			'dueDate' in body && body.dueDate !== null ? checkDueDate(body.dueDate) : null,
			'tagIds' in body ? checkTagIds(body.tagIds, await repo.listTags(userId)) : null,
		]);
		if (error) {
			res.status(400).json({ error });
			return;
		}

		const fields: TaskUpdateFields = {};
		if ('title' in body) fields.title = body.title as string;
		// JSON 请求只会给出 null（不会有 undefined）：null → 清除
		if ('description' in body) {
			fields.description = body.description === null ? null : (body.description as string);
		}
		if ('completed' in body) fields.completed = body.completed as boolean;
		if ('priority' in body) fields.priority = body.priority as Priority;
		if ('dueDate' in body) {
			fields.dueDate = body.dueDate === null ? null : (body.dueDate as string);
		}
		if ('tagIds' in body) fields.tagIds = [...(body.tagIds as string[])];

		const updated = await repo.updateTask(userId, task.id, fields);
		if (!updated) {
			res.status(404).json({ error: `task not found: ${id}` });
			return;
		}
		res.json(updated);
	});

	// DELETE /api/tasks/:id —— 不存在返 404
	router.delete('/:id', async (req: Request, res: Response) => {
		const userId = requestUserId(req);
		const id = routeId(req);
		const exists = (await repo.listTasks(userId)).some((t) => t.id === id);
		if (!exists) {
			res.status(404).json({ error: `task not found: ${id}` });
			return;
		}

		await repo.deleteTask(userId, id);
		res.status(204).end();
	});

	return router;
}
