import { createHash, randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { unbindWechatAccount } from '../account-ops.js';
import { requireAuth, signToken } from '../auth.js';
import { env } from '../env.js';
import { readBody } from '../http.js';
import { getDatabaseUrl, withRetry } from '../db.js';

/** 微信小程序 code2session 接口地址 */
const WX_CODE2SESSION_URL = 'https://api.weixin.qq.com/sns/jscode2session';

interface WxSession {
	openid: string;
	session_key: string;
	unionid?: string;
	errcode?: number;
	errmsg?: string;
}

/** 调用微信 code2session 换取 openid */
async function code2session(code: string): Promise<WxSession> {
	const appid = env.WX_APPID;
	const secret = env.WX_SECRET;
	if (!appid || !secret) {
		const err = new Error('WX_NOT_CONFIGURED') as Error & { status: number; code: string };
		err.status = 503;
		err.code = 'WX_NOT_CONFIGURED';
		throw err;
	}

	const url = `${WX_CODE2SESSION_URL}?appid=${encodeURIComponent(appid)}&secret=${encodeURIComponent(secret)}&js_code=${encodeURIComponent(code)}&grant_type=authorization_code`;
	const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
	if (!res.ok) {
		const err = new Error(`微信接口异常（HTTP ${res.status}）`) as Error & { status: number };
		err.status = 502;
		throw err;
	}
	const data = (await res.json()) as WxSession;
	if (data.errcode || !data.openid) {
		const err = new Error(
			`微信登录失败：${data.errmsg || '未知错误'}（code=${data.errcode}）`,
		) as Error & { status: number };
		err.status = 401;
		throw err;
	}
	return data;
}

/** 按 openid 查找用户 */
async function findUserByOpenid(
	openid: string,
): Promise<{ id: string; username: string; display_name: string | null } | null> {
	const rows = (await withRetry(
		(sql) => sql`SELECT id, username, display_name FROM users WHERE wx_openid = ${openid}`,
	)) as Array<{ id: string; username: string; display_name: string | null }>;
	return rows[0] ?? null;
}

/** 创建微信用户（无密码占位，防截断碰撞 + 并发唯一冲突重查） */
async function createWxUser(
	openid: string,
): Promise<{ id: string; username: string; display_name?: string | null }> {
	const id = randomUUID();
	const username = `wx_${createHash('sha256').update(openid, 'utf8').digest('hex').slice(0, 16)}`;
	try {
		await withRetry(
			(sql) => sql`
				INSERT INTO users (id, username, password_hash, wx_openid)
				VALUES (${id}, ${username}, '__wx_no_password__', ${openid})`,
		);
		return { id, username };
	} catch (err) {
		const code = (err as { code?: unknown } | null)?.code;
		if (code === '23505') {
			const raced = await findUserByOpenid(openid);
			if (raced) return raced;
		}
		throw err;
	}
}

function requirePostgresForWx(res: Response): boolean {
	if (!getDatabaseUrl()) {
		res.status(503).json({
			error: '微信账号功能需要云端 PostgreSQL（REPO_MODE=json 下不可用）',
		});
		return false;
	}
	return true;
}

/** 检查 openid 是否已被其他用户绑定 */
async function isOpenidBound(openid: string, excludeUserId: string): Promise<boolean> {
	const rows = (await withRetry(
		(sql) => sql`SELECT id FROM users WHERE wx_openid = ${openid} AND id != ${excludeUserId}`,
	)) as Array<{ id: string }>;
	return rows.length > 0;
}

export function createWxAuthRouter(): Router {
	const router = Router();

	// POST /api/auth/wx-login —— 微信小程序静默登录
	router.post('/wx-login', async (req: Request, res: Response, next) => {
		try {
			if (!requirePostgresForWx(res)) return;
			const body = readBody(req);
			const code = body.code;
			if (typeof code !== 'string' || code.trim() === '') {
				res.status(400).json({ error: 'code 不能为空' });
				return;
			}

			const session = await code2session(code);
			const existing = await findUserByOpenid(session.openid);

			let user: { id: string; username: string; display_name?: string | null };
			if (existing) {
				user = existing;
			} else {
				user = await createWxUser(session.openid);
			}

			const token = await signToken(user.id, user.username);
			res.json({
				token,
				user: {
					id: user.id,
					username: user.username,
					displayName:
						(user as { display_name?: string | null }).display_name ?? user.username,
				},
			});
		} catch (err) {
			next(err);
		}
	});

	// POST /api/auth/wx-bind —— 已登录用户绑定微信
	router.post('/wx-bind', requireAuth, async (req: Request, res: Response, next) => {
		try {
			if (!requirePostgresForWx(res)) return;
			const body = readBody(req);
			const code = body.code;
			if (typeof code !== 'string' || code.trim() === '') {
				res.status(400).json({ error: 'code 不能为空' });
				return;
			}

			const userId = (req as unknown as { userId: string }).userId;
			const session = await code2session(code);

			// 检查该 openid 是否已被其他用户绑定
			if (await isOpenidBound(session.openid, userId)) {
				res.status(409).json({ error: '该微信已绑定其他账号' });
				return;
			}

			await withRetry(
				(sql) => sql`UPDATE users SET wx_openid = ${session.openid} WHERE id = ${userId}`,
			);
			res.json({ ok: true });
		} catch (err) {
			next(err);
		}
	});

	// DELETE /api/auth/wx-bind —— 解除微信绑定（保留密码账号）
	router.delete('/wx-bind', requireAuth, async (req: Request, res: Response, next) => {
		try {
			if (!requirePostgresForWx(res)) return;
			const userId = (req as unknown as { userId: string }).userId;
			const outcome = await unbindWechatAccount(userId);
			if (!outcome.ok) {
				res.status(outcome.status).json({ error: outcome.error, code: outcome.code });
				return;
			}
			res.json({ ok: true, unbound: true });
		} catch (err) {
			next(err);
		}
	});

	return router;
}
