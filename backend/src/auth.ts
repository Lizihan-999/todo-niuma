import type { NextFunction, Request, Response } from 'express';
import { SignJWT, jwtVerify } from 'jose';
import { env } from './env.js';

/** 登录凭证 cookie 名（前后端约定） */
export const AUTH_COOKIE_NAME = 'token';

/** 凭证有效期：7 天 */
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 惰性获取密钥：模块加载不检查环境变量（无密钥环境照常启动，
 * 例如纯健康检查场景），只在真正签发/校验时缺失才抛出清晰错误。
 */
function getSecret(): Uint8Array {
	const secret = env.JWT_SECRET;
	if (!secret) {
		throw new Error('服务端缺少 JWT_SECRET 环境变量，无法签发/校验登录凭证');
	}
	return new TextEncoder().encode(secret);
}

export interface AuthPayload {
	/** 用户 id（JWT sub） */
	sub: string;
	username: string;
}

/** 签发 HS256 JWT：payload { sub: userId, username }，有效期 7 天 */
export async function signToken(userId: string, username: string): Promise<string> {
	return new SignJWT({ username })
		.setProtectedHeader({ alg: 'HS256' })
		.setSubject(userId)
		.setIssuedAt()
		.setExpirationTime('7d')
		.sign(getSecret());
}

/** 验签：成功返回 payload，任何失败（过期/篡改/无密钥）返回 null */
export async function verifyToken(token: string): Promise<AuthPayload | null> {
	try {
		const { payload } = await jwtVerify(token, getSecret());
		if (typeof payload.sub !== 'string' || payload.sub === '') return null;
		return { sub: payload.sub, username: typeof payload.username === 'string' ? payload.username : '' };
	} catch {
		return null;
	}
}

/** 统一封装登录 cookie：httpOnly + secure + sameSite=lax，7 天，根路径 */
export function setAuthCookie(res: Response, token: string): void {
	res.cookie(AUTH_COOKIE_NAME, token, {
		httpOnly: true,
		secure: true,
		sameSite: 'lax',
		maxAge: SEVEN_DAYS_MS,
		path: '/',
	});
}

/** 清除登录 cookie（属性必须与种下时一致才能被浏览器删除） */
export function clearAuthCookie(res: Response): void {
	res.clearCookie(AUTH_COOKIE_NAME, {
		httpOnly: true,
		secure: true,
		sameSite: 'lax',
		path: '/',
	});
}

/**
 * 鉴权中间件：优先从 req.cookies.token 解析，兜底从 Authorization: Bearer 解析。
 * 成功挂 (req as any).userId / (req as any).username；失败/缺失统一 401。
 */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
	const token = (req.cookies as Record<string, string> | undefined)?.[AUTH_COOKIE_NAME]
		?? req.headers.authorization?.replace(/^Bearer\s+/i, '');
	if (typeof token !== 'string' || token === '') {
		res.status(401).json({ error: '登录已失效，请重新登录' });
		return;
	}

	verifyToken(token)
		.then((payload) => {
			if (!payload) {
				res.status(401).json({ error: '登录已失效，请重新登录' });
				return;
			}
			(req as unknown as { userId: string }).userId = payload.sub;
			(req as unknown as { username: string }).username = payload.username;
			next();
		})
		.catch(next);
}
