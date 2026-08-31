import type { Request } from 'express';

/** 把 req.body 收敛为对象形态（非对象时给空对象），供路由统一读取字段。 */
export function readBody(req: Request): Record<string, unknown> {
	return typeof req.body === 'object' && req.body !== null
		? (req.body as Record<string, unknown>)
		: {};
}
