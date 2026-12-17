import { Router, type Request, type Response } from 'express';
import bcrypt from 'bcryptjs';
import type { LoginInput, RegisterInput } from '@todo/shared';
import { clearAuthCookie, requireAuth, setAuthCookie, signToken } from '../auth.js';
import { readBody } from '../http.js';
import type { TodoRepo } from '../repo.js';

/** bcrypt 哈希成本（纯 JS 实现，10 轮足够且不吃 CPU 配额） */
const BCRYPT_COST = 10;
const DUMMY_PASSWORD_HASH = '$2b$10$CwTycUXWue0Thq9StjUM0uJ8l4n6nE5L0s2yL6fY8l5w1rW9g6a4u';

function isDuplicateUserError(err: unknown): boolean {
	if (!err || typeof err !== 'object') return false;
	const code = (err as { code?: unknown }).code;
	const msg = err instanceof Error ? err.message : '';
	return code === '23505' || /duplicate|already exists|unique/i.test(msg);
}

/** 注册入参校验：返回错误文案或 null；梗风但不失准确 */
function validateRegister(body: Record<string, unknown>): string | null {
	const { username, password } = body as Partial<RegisterInput>;
	if (typeof username !== 'string' || username.trim() === '') {
		return '工号总得填一个吧';
	}
	const trimmed = username.trim();
	if (trimmed.length > 30) {
		return '工号太长了，30 个字符以内';
	}
	if (/^wx_/i.test(trimmed)) {
		return 'wx_ 前缀保留给微信快捷登录，请换个工号';
	}
	if (typeof password !== 'string' || password.length < 8) {
		return '密码至少要 8 位，安全第一';
	}
	return null;
}

export function createAuthRouter(repo: TodoRepo): Router {
	const router = Router();

	// POST /api/auth/register —— 注册即登录：成功直接种 cookie
	router.post('/register', async (req: Request, res: Response, next) => {
		try {
			const body = readBody(req);
			const error = validateRegister(body);
			if (error) {
				res.status(400).json({ error });
				return;
			}
			const username = (body.username as string).trim();
			const password = body.password as string;

			// 先查后建：常规路径给友好 409；并发竞争由库层唯一约束兜底
			const existing = await repo.findUserByUsername(username);
			if (existing) {
				res.status(409).json({ error: '这个工号已被占用' });
				return;
			}

			const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
			let user: Awaited<ReturnType<TodoRepo['createUser']>>;
			try {
				user = await repo.createUser(username, passwordHash);
			} catch (err) {
				if (isDuplicateUserError(err)) {
					res.status(409).json({ error: '这个工号已被占用' });
					return;
				}
				throw err;
			}

			const token = await signToken(user.id, user.username);
			setAuthCookie(res, token);
			res.status(201).json({
				user: { id: user.id, username: user.username },
				...(req.get('X-Auth-Mode') === 'bearer' ? { token } : {}),
			});
		} catch (err) {
			next(err);
		}
	});

	// POST /api/auth/login —— 用户不存在与密码错误统一 401，不泄露工号是否存在
	router.post('/login', async (req: Request, res: Response, next) => {
		try {
			const body = readBody(req) as Partial<LoginInput>;
			const { username, password } = body;
			if (typeof username !== 'string' || typeof password !== 'string') {
				res.status(401).json({ error: '工号或密码不对，再试试' });
				return;
			}

			const trimmed = username.trim();
			const user = await repo.findUserByUsername(trimmed);
			const ok = await bcrypt.compare(
				password,
				user ? user.passwordHash : DUMMY_PASSWORD_HASH,
			);
			if (!user || !ok) {
				res.status(401).json({ error: '工号或密码不对，再试试' });
				return;
			}

			const token = await signToken(user.id, user.username);
			setAuthCookie(res, token);
			res.json({
				user: { id: user.id, username: user.username },
				...(req.get('X-Auth-Mode') === 'bearer' ? { token } : {}),
			});
		} catch (err) {
			next(err);
		}
	});

	// POST /api/auth/logout —— 清 cookie 即登出（JWT 无状态，7 天自然过期）
	router.post('/logout', (_req: Request, res: Response) => {
		clearAuthCookie(res);
		res.status(204).end();
	});

	// GET /api/auth/me —— 回显当前登录用户（requireAuth 已挂 userId/username）
	router.get('/me', requireAuth, (req: Request, res: Response) => {
		const authed = req as unknown as { userId: string; username: string };
		res.json({ user: { id: authed.userId, username: authed.username } });
	});

	return router;
}
