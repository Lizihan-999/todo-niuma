import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { Tag } from '@todo/shared';
import { readBody } from '../http.js';
import type { TagUpdateFields, TodoRepo } from '../repo.js';
import { checkTagColor, checkTagName, combineErrors } from '../validate.js';

/** 鉴权后由 requireAuth 挂真实 userId；'local' 仅作防御性兜底 */
function requestUserId(req: Request): string {
	return (req as unknown as { userId?: string }).userId ?? 'local';
}

/** Express 5 参数类型收窄为单值字符串 */
function routeId(req: Request): string {
	return req.params.id as string;
}

export function createTagsRouter(repo: TodoRepo): Router {
	const router = Router();

	// GET /api/tags
	router.get('/', async (req: Request, res: Response) => {
		res.json(await repo.listTags(requestUserId(req)));
	});

	// POST /api/tags —— name 重复返 409
	router.post('/', async (req: Request, res: Response) => {
		const userId = requestUserId(req);
		const body = readBody(req);

		const error = combineErrors([
			checkTagName(body.name),
			body.color !== undefined && body.color !== null ? checkTagColor(body.color) : null,
		]);
		if (error) {
			res.status(400).json({ error });
			return;
		}

		const name = (body.name as string).trim();
		const tag: Tag = { id: randomUUID(), name, createdAt: new Date().toISOString() };
		if (body.color !== undefined && body.color !== null) tag.color = body.color as string;

		const outcome = await repo.createTag(userId, tag);
		if (outcome.duplicate) {
			res.status(409).json({ error: `tag name already exists: ${name}` });
			return;
		}
		res.status(201).json(outcome.tag);
	});

	// PATCH /api/tags/:id
	router.patch('/:id', async (req: Request, res: Response) => {
		const userId = requestUserId(req);
		const id = routeId(req);
		const tags = await repo.listTags(userId);
		const tag = tags.find((t) => t.id === id);
		if (!tag) {
			res.status(404).json({ error: `tag not found: ${id}` });
			return;
		}

		const body = readBody(req);
		const error = combineErrors([
			'name' in body ? checkTagName(body.name) : null,
			'color' in body && body.color !== undefined && body.color !== null
				? checkTagColor(body.color)
				: null,
		]);
		if (error) {
			res.status(400).json({ error });
			return;
		}

		const fields: TagUpdateFields = {};
		if ('name' in body) {
			const name = (body.name as string).trim();
			if (tags.some((t) => t.id !== tag.id && t.name === name)) {
				res.status(409).json({ error: `tag name already exists: ${name}` });
				return;
			}
			fields.name = name;
		}
		if ('color' in body) {
			fields.color =
				body.color === undefined || body.color === null ? null : (body.color as string);
		}

		const outcome = await repo.updateTag(userId, tag.id, fields);
		if (outcome.duplicate) {
			res.status(409).json({ error: `tag name already exists: ${fields.name}` });
			return;
		}
		res.json(outcome.tag);
	});

	// DELETE /api/tags/:id —— 同步从所有任务 tagIds 中剔除该 id
	router.delete('/:id', async (req: Request, res: Response) => {
		const userId = requestUserId(req);
		const id = routeId(req);
		const exists = (await repo.listTags(userId)).some((t) => t.id === id);
		if (!exists) {
			res.status(404).json({ error: `tag not found: ${id}` });
			return;
		}

		await repo.deleteTag(userId, id);
		res.status(204).end();
	});

	return router;
}
