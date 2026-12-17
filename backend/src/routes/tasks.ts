import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type {
	Priority,
	Recurrence,
	SortOrder,
	Task,
	TaskCreateInput,
	TaskSortKey,
} from '@todo/shared';
import { readBody } from '../http.js';
import {
	listTaskBlockers,
	recordTaskBlocker,
	type BlockerReasonCode,
} from '../execution-assistant.js';
import type { TaskUpdateFields, TodoRepo } from '../repo.js';
import {
	checkDescription,
	checkDueDate,
	checkPriority,
	checkRecurrence,
	checkTagIds,
	checkTitle,
	combineErrors,
} from '../validate.js';

const PRIORITY_RANK: Record<Priority, number> = { low: 1, medium: 2, high: 3 };
const SORT_KEYS: readonly TaskSortKey[] = ['dueDate', 'priority', 'createdAt'];

/**
 * UUID 形态守卫（评审修复轮 M1）。
 * 五期删掉 404 全量预检后，非 UUID 的 :id 会直进 SQL 报 22P02（invalid_text_representation），
 * 而 db.ts 的 isRetryable 只排除 23xxx → withRetry 白重试 3 次 → 抛出 → 500 且泄露 PG 原始报错文本。
 * 故在 handler 取到 id 后立即拦为既有 404 文案：不进 SQL、0 额外往返、不触发重试。
 * 与 routes/chat.ts 的 isSessionId 同款做法（正则逐字一致）。
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 批量入库上限（AI 拆解一次最多落 20 条） */
const BATCH_MAX = 20;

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
	// 五期无需改动：completed 过滤作用在 toTask 派生输出上，
	// ?completed=false 自动是「今天还没打的每日任务」，?completed=true 自动是「今天已打」。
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
			body.tagIds !== undefined
				? checkTagIds(body.tagIds, await repo.listTags(userId))
				: null,
			body.recurrence !== undefined ? checkRecurrence(body.recurrence) : null,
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
			recurrence: (body.recurrence as Recurrence | undefined) ?? 'once',
		};
		if (body.description !== undefined) task.description = body.description as string;
		if (body.dueDate !== undefined) task.dueDate = body.dueDate as string;

		await repo.createTask(userId, task);
		res.status(201).json(task);
	});

	// POST /api/tasks/batch —— AI 一期：批量入库。
	// 非数组/空/超 20 条 → 400；逐条复用单条创建同款校验，任一非法整体 400 并指明第几条。
	router.post('/batch', async (req: Request, res: Response) => {
		const userId = requestUserId(req);
		const body = readBody(req);

		if (!Array.isArray(body.tasks)) {
			res.status(400).json({ error: 'tasks 必须是数组' });
			return;
		}
		if (body.tasks.length === 0) {
			res.status(400).json({ error: 'tasks 不能为空，至少给一条' });
			return;
		}
		if (body.tasks.length > BATCH_MAX) {
			res.status(400).json({
				error: `一次最多批量建 ${BATCH_MAX} 条，这次来了 ${body.tasks.length} 条`,
			});
			return;
		}

		const tags = await repo.listTags(userId);
		const errors: string[] = [];
		(body.tasks as unknown[]).forEach((entry, index) => {
			if (typeof entry !== 'object' || entry === null) {
				errors.push(`第 ${index + 1} 条：条目必须是对象`);
				return;
			}
			const item = entry as TaskCreateInput;
			const error = combineErrors([
				checkTitle(item.title),
				item.description !== undefined ? checkDescription(item.description) : null,
				item.priority !== undefined ? checkPriority(item.priority) : null,
				item.dueDate !== undefined ? checkDueDate(item.dueDate) : null,
				item.tagIds !== undefined ? checkTagIds(item.tagIds, tags) : null,
				item.recurrence !== undefined ? checkRecurrence(item.recurrence) : null,
			]);
			if (error) errors.push(`第 ${index + 1} 条：${error}`);
		});
		if (errors.length > 0) {
			res.status(400).json({ error: errors.join('; ') });
			return;
		}

		const now = new Date().toISOString();
		const tasks: Task[] = (body.tasks as TaskCreateInput[]).map((item) => {
			const task: Task = {
				id: randomUUID(),
				title: item.title,
				completed: false,
				priority: item.priority ?? 'medium',
				tagIds: [...(item.tagIds ?? [])],
				createdAt: now,
				updatedAt: now,
				recurrence: item.recurrence ?? 'once',
			};
			if (item.description !== undefined) task.description = item.description;
			if (item.dueDate !== undefined) task.dueDate = item.dueDate;
			return task;
		});

		const created = await repo.createTasks(userId, tasks);
		res.status(201).json(created);
	});

	/**
	 * PATCH /api/tasks/:id —— 部分更新，description / dueDate 传 null 时清除。
	 *
	 * 五期关键改动：
	 * - 删除 listTasks 全量扫 404 预检（3→1 往返的关键一步），改由操作结果判 404
	 * - 若目标是每日任务且 payload 含 completed，改走 repo.setDailyCompletion（倒灌陷阱第一道防线），
	 *   绝不进 repo.updateTask 直写 completed 列
	 * - 响应 res.json(updated) 回带派生的 completed/doneToday/streak（前端零额外请求刷新 streak 的唯一来源）
	 */
	router.patch('/:id', async (req: Request, res: Response) => {
		const userId = requestUserId(req);
		const id = routeId(req);
		// UUID 形态守卫（M1）：非法 id 立即 404，不进 SQL、0 额外往返、不触发 withRetry 白重试
		if (!UUID_RE.test(id)) {
			res.status(404).json({ error: `task not found: ${id}` });
			return;
		}

		const body = readBody(req);
		const error = combineErrors([
			'title' in body ? checkTitle(body.title) : null,
			// description 允许 null（清除），此时跳过字符串校验
			'description' in body && body.description !== null
				? checkDescription(body.description)
				: null,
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

		// 五期：若 payload 含 completed，先尝试 setDailyCompletion（内部判断是否每日任务）
		// 这是倒灌陷阱第一道防线：每日任务绝不把客户端 completed 直送 updateTask 写列
		let dailyResult: Awaited<ReturnType<TodoRepo['setDailyCompletion']>> | null = null;
		if ('completed' in body) {
			dailyResult = await repo.setDailyCompletion(userId, id, body.completed as boolean);
			if (dailyResult.status === 'not_found') {
				res.status(404).json({ error: `task not found: ${id}` });
				return;
			}
			if (dailyResult.status === 'ok') {
				// 每日任务打卡成功；检查是否还有其他字段需要更新
				const { completed: _c, ...otherFields } = fields;
				const hasOtherFields = Object.keys(otherFields).length > 0;
				if (hasOtherFields) {
					// 还有其他字段：走 updateTask（其防御性纵深会自动忽略 completed）
					const updated = await repo.updateTask(userId, id, otherFields);
					if (!updated) {
						res.status(404).json({ error: `task not found: ${id}` });
						return;
					}
					res.json(updated);
				} else {
					res.json(dailyResult.task);
				}
				return;
			}
			// status === 'not_daily'：非每日任务，fall through 到 updateTask
		}

		const updated = await repo.updateTask(userId, id, fields);
		if (!updated) {
			res.status(404).json({ error: `task not found: ${id}` });
			return;
		}
		res.json(updated);
	});

	// GET /api/tasks/blockers —— P1：查询未完成任务阻塞/延期原因记录
	router.get('/blockers', async (req: Request, res: Response, next) => {
		try {
			const userId = requestUserId(req);
			const taskId = typeof req.query.taskId === 'string' ? req.query.taskId : undefined;
			res.json(await listTaskBlockers(userId, taskId));
		} catch (err) {
			next(err);
		}
	});

	// POST /api/tasks/:id/blocker —— P1：记录任务未完成/延期原因
	router.post('/:id/blocker', async (req: Request, res: Response, next) => {
		try {
			const userId = requestUserId(req);
			const id = routeId(req);
			const body = readBody(req);
			const created = await recordTaskBlocker(repo, userId, id, {
				reasonCode: body.reasonCode as BlockerReasonCode,
				note: typeof body.note === 'string' ? body.note : undefined,
				saveMemory: typeof body.saveMemory === 'boolean' ? body.saveMemory : undefined,
			});
			res.status(201).json(created);
		} catch (err) {
			next(err);
		}
	});

	// DELETE /api/tasks/:id —— 五期改用 repo.deleteTask 的 RETURNING 结果判 404（2→1 往返）
	router.delete('/:id', async (req: Request, res: Response) => {
		const userId = requestUserId(req);
		const id = routeId(req);
		// UUID 形态守卫（M1）：同 PATCH——非法 id 立即 404，不进 SQL、不触发 withRetry 白重试
		if (!UUID_RE.test(id)) {
			res.status(404).json({ error: `task not found: ${id}` });
			return;
		}
		const deleted = await repo.deleteTask(userId, id);
		if (!deleted) {
			res.status(404).json({ error: `task not found: ${id}` });
			return;
		}
		res.status(204).end();
	});

	return router;
}
