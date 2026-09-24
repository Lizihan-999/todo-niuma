import type { NextFunction, Request, Response } from 'express';
import { withRetry } from '../db.js';
import { env } from '../env.js';
import { readBody } from '../http.js';

// --- Token 缓存 ---

let cachedToken: string | null = null;
let tokenExpiresAt = 0;

/**
 * 获取微信接口调用凭据（access_token），带内存缓存。
 * 有效期 7200s，提前 300s 刷新避免边界过期。
 */
export async function getWxAccessToken(): Promise<string> {
	const now = Date.now();
	if (cachedToken && now < tokenExpiresAt) {
		return cachedToken;
	}

	const appid = env.WX_APPID;
	const secret = env.WX_SECRET;
	if (!appid || !secret) {
		throw new Error('WX_APPID / WX_SECRET 未配置');
	}

	const url = `https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(appid)}&secret=${encodeURIComponent(secret)}`;
	const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
	if (!res.ok) {
		throw new Error(`获取 access_token 失败（HTTP ${res.status}）`);
	}

	const data = (await res.json()) as {
		access_token?: string;
		expires_in?: number;
		errcode?: number;
		errmsg?: string;
	};

	if (!data.access_token) {
		throw new Error(`微信 token 接口异常：${data.errmsg ?? '未知错误'}（code=${data.errcode}）`);
	}

	cachedToken = data.access_token;
	// 提前 300s 过期
	tokenExpiresAt = now + (data.expires_in ?? 7200) * 1000 - 300_000;
	return cachedToken;
}

// --- 文本内容安全检测 ---

export interface CheckResult {
	pass: boolean;
	label?: string;
}

/**
 * 调用微信 security.msgSecCheck v2 接口检测文本内容。
 * scene: 1=资料, 2=评论, 3=论坛, 4=社交日志（此处用 1）
 */
export async function checkText(content: string, openid: string): Promise<CheckResult> {
	const token = await getWxAccessToken();
	const url = `https://api.weixin.qq.com/wxa/msg_sec_check?access_token=${encodeURIComponent(token)}`;

	const res = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ version: 2, openid, scene: 1, content }),
		signal: AbortSignal.timeout(10_000),
	});

	if (!res.ok) {
		// 接口异常不阻塞用户，视为通过
		console.error(`[content-security] msg_sec_check HTTP ${res.status}`);
		return { pass: true };
	}

	const data = (await res.json()) as {
		errcode?: number;
		result?: { suggest?: string; label?: number };
	};

	// errcode=87014 表示内容含有违规信息
	if (data.errcode === 87014) {
		return { pass: false, label: String(data.result?.label ?? 'unknown') };
	}

	// suggest === 'risky' 也视为不通过
	if (data.result?.suggest === 'risky') {
		return { pass: false, label: String(data.result?.label ?? 'unknown') };
	}

	return { pass: true };
}

// --- 图片内容安全检测（异步） ---

/**
 * 调用微信 security.mediaCheckAsync 接口异步检测图片。
 * 仅提交检测请求并记录日志，不阻塞用户操作。
 */
export async function checkImage(mediaUrl: string, openid: string): Promise<void> {
	try {
		const token = await getWxAccessToken();
		const url = `https://api.weixin.qq.com/wxa/media_check_async?access_token=${encodeURIComponent(token)}`;

		const res = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ media_url: mediaUrl, media_type: 2, version: 2, openid }),
			signal: AbortSignal.timeout(10_000),
		});

		if (!res.ok) {
			console.error(`[content-security] media_check_async HTTP ${res.status}`);
			return;
		}

		const data = (await res.json()) as { errcode?: number; errmsg?: string; trace_id?: string };
		if (data.errcode && data.errcode !== 0) {
			console.error(`[content-security] media_check_async 失败: ${data.errmsg}（code=${data.errcode}）`);
		} else {
			console.log(`[content-security] 图片异步审核已提交, trace_id=${data.trace_id}`);
		}
	} catch (err) {
		console.error('[content-security] checkImage 异常:', err);
	}
}

// --- 获取用户 wx_openid ---

async function getUserOpenid(userId: string): Promise<string | null> {
	try {
		const rows = (await withRetry(
			(sql) => sql`SELECT wx_openid FROM users WHERE id = ${userId}`,
		)) as Array<{ wx_openid: string | null }>;
		return rows[0]?.wx_openid ?? null;
	} catch {
		// DB 不可用（本地 JsonRepo 模式等）→ 无法获取 openid，跳过检测
		return null;
	}
}

// --- 路由文本提取 ---

/**
 * 根据请求方法和路径提取待检测的 UGC 文本。
 * 返回空字符串表示该请求无需检测。
 */
function extractText(req: Request): string {
	const method = req.method.toUpperCase();
	const path = req.originalUrl || req.url;
	const body = readBody(req);

	// POST/PATCH /api/tasks -> title + description
	if ((method === 'POST' || method === 'PATCH') && path.includes('/api/tasks')) {
		const parts: string[] = [];
		if (typeof body.title === 'string') parts.push(body.title);
		if (typeof body.description === 'string') parts.push(body.description);
		return parts.join('\n');
	}

	// POST /api/chat/sessions/:id/messages -> content
	if (method === 'POST' && /\/api\/chat\/sessions\/[^/]+\/messages/.test(path)) {
		return typeof body.content === 'string' ? body.content : '';
	}

	// POST /api/kb/items -> content
	if (method === 'POST' && path.includes('/api/kb/items')) {
		return typeof body.content === 'string' ? body.content : '';
	}

	return '';
}

// --- Express 中间件 ---

/**
 * 内容安全中间件：对 UGC 文本调用微信 msg_sec_check 进行合规审核。
 *
 * 降级策略：
 * - WX_APPID / WX_SECRET 未配置 → 直接放行（开发环境不阻塞）
 * - 用户无 wx_openid（邮箱注册用户）→ 直接放行
 * - 接口调用失败 → 记录日志后放行（不因审核服务不可用阻塞正常业务）
 */
export function contentSecurityMiddleware(req: Request, res: Response, next: NextFunction): void {
	const appid = env.WX_APPID;
	const secret = env.WX_SECRET;

	// 未配置微信凭据 → 放行
	if (!appid || !secret) {
		next();
		return;
	}

	const text = extractText(req);
	// 无待检文本 → 放行
	if (!text.trim()) {
		next();
		return;
	}

	const userId = (req as unknown as { userId?: string }).userId;
	if (!userId) {
		next();
		return;
	}

	getUserOpenid(userId)
		.then(async (openid) => {
			// 无 openid（邮箱用户或 DB 不可用）→ 放行
			if (!openid) {
				next();
				return;
			}

			try {
				const result = await checkText(text, openid);
				if (!result.pass) {
					res.status(400).json({
						error: '内容涉嫌违规，请修改后重试',
						code: 'CONTENT_BLOCKED',
					});
					return;
				}
				next();
			} catch (err) {
				// API 调用异常 → 不阻塞用户
				console.error('[content-security] checkText 异常，放行:', err);
				next();
			}
		})
		.catch((err) => {
			console.error('[content-security] 中间件异常，放行:', err);
			next();
		});
}
