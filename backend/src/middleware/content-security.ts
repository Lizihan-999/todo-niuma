import type { NextFunction, Request, Response } from 'express';
import { getDatabaseUrl, withRetry } from '../db.js';
import { env } from '../env.js';
import { readBody } from '../http.js';
import { recordAiSignal } from '../observability.js';

// --- Token 缓存 ---

let cachedToken: string | null = null;
let tokenExpiresAt = 0;
let tokenInFlight: Promise<string> | null = null;

/**
 * 获取微信接口调用凭据（access_token），带内存缓存与并发 Single-Flight。
 * 有效期 7200s，提前 300s 刷新避免边界过期。
 */
export async function getWxAccessToken(): Promise<string> {
	const now = Date.now();
	if (cachedToken && now < tokenExpiresAt) {
		return cachedToken;
	}
	if (tokenInFlight) return tokenInFlight;

	const appid = env.WX_APPID;
	const secret = env.WX_SECRET;
	if (!appid || !secret) {
		throw new Error('WX_APPID / WX_SECRET 未配置');
	}

	tokenInFlight = (async () => {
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
			throw new Error(
				`微信 token 接口异常：${data.errmsg ?? '未知错误'}（code=${data.errcode}）`,
			);
		}

		cachedToken = data.access_token;
		// 提前 300s 过期
		tokenExpiresAt = Date.now() + (data.expires_in ?? 7200) * 1000 - 300_000;
		return cachedToken;
	})().finally(() => {
		tokenInFlight = null;
	});
	return tokenInFlight;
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
		// 由调用方执行故障放行策略，不能把服务故障记录成审核通过。
		throw new Error(`msg_sec_check HTTP ${res.status}`);
	}

	const data = (await res.json()) as {
		errcode?: number;
		result?: { suggest?: string; label?: number };
	};

	// errcode=87014 表示内容含有违规信息
	if (data.errcode === 87014) {
		return { pass: false, label: String(data.result?.label ?? 'unknown') };
	}

	// suggest === 'risky' 或 review（严格模式下）视为不通过
	if (
		data.result?.suggest === 'risky' ||
		(data.result?.suggest === 'review' && process.env.CONTENT_SECURITY_FAIL_MODE === 'closed')
	) {
		return { pass: false, label: String(data.result?.label ?? 'unknown') };
	}
	if (data.errcode || !data.result?.suggest) {
		throw new Error('msg_sec_check returned an unavailable result');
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
			console.error(
				`[content-security] media_check_async 失败: ${data.errmsg}（code=${data.errcode}）`,
			);
		} else {
			console.log(`[content-security] 图片异步审核已提交, trace_id=${data.trace_id}`);
		}
	} catch (err) {
		console.error('[content-security] checkImage 异常:', err);
	}
}

// --- 获取用户 wx_openid ---

async function getUserOpenid(userId: string): Promise<string | null> {
	if (!getDatabaseUrl()) {
		return null;
	}
	const rows = (await withRetry(
		(sql) => sql`SELECT wx_openid FROM users WHERE id = ${userId}`,
	)) as Array<{ wx_openid: string | null }>;
	return rows[0]?.wx_openid ?? null;
}

// 同一检查器供 JSON 路由及上传解析后的文本复用。
export interface ContentSecurityDeps {
	enabled(): boolean;
	getOpenid(userId: string): Promise<string | null>;
	check(content: string, openid: string): Promise<CheckResult>;
}
const defaults: ContentSecurityDeps = {
	enabled: () => Boolean(env.WX_APPID && env.WX_SECRET),
	getOpenid: getUserOpenid,
	check: checkText,
};

export function extractTexts(req: Request): string[] {
	const method = req.method.toUpperCase();
	const path = (req.originalUrl || req.url).split('?')[0].replace(/\/$/, '');
	const body = readBody(req);
	const pick = (item: unknown, fields: string[]): string[] => {
		if (!item || typeof item !== 'object') return [];
		return fields
			.map((key) => (item as Record<string, unknown>)[key])
			.filter((v): v is string => typeof v === 'string');
	};
	if ((method === 'POST' || method === 'PATCH') && /^\/api\/tasks(?:\/[^/]+)?$/.test(path)) {
		return path === '/api/tasks/batch' && Array.isArray(body.tasks)
			? body.tasks.flatMap((item) => pick(item, ['title', 'description']))
			: pick(body, ['title', 'description']);
	}
	if (method === 'POST' && path === '/api/chat/send') return pick(body, ['message']);
	if (method === 'POST' && path === '/api/chat/plans') return pick(body, ['goal']);
	if (
		method === 'POST' &&
		/^\/api\/chat\/plans\/[^/]+\/decision$/.test(path) &&
		Array.isArray(body.items)
	) {
		return body.items.flatMap((item) => pick(item, ['title', 'description']));
	}
	if ((method === 'POST' || method === 'PATCH') && /^\/api\/tags(?:\/[^/]+)?$/.test(path)) {
		return pick(body, ['name']);
	}
	if (method === 'PATCH' && path === '/api/profile') {
		return pick(body, ['displayName', 'motto']);
	}
	if (method === 'POST' && /^\/api\/kb\/items(?:\/batch)?$/.test(path)) {
		return path.endsWith('/batch') && Array.isArray(body.items)
			? body.items.flatMap((item) => pick(item, ['title', 'content']))
			: pick(body, ['title', 'content']);
	}
	if (method === 'POST' && path === '/api/profile/feedback') return pick(body, ['content']);
	if (method === 'POST' && /^\/api\/tasks\/[^/]+\/blocker$/.test(path))
		return pick(body, ['note']);
	if (method === 'POST' && /^\/api\/chat\/plans\/[^/]+\/replan$/.test(path))
		return pick(body, ['reason']);
	return [];
}

/** 框架无关的用户文本内容安全检测，供 Express 中间件与 MCP 写入工具共用。 */
export async function assertTextAllowedForUser(
	userId: string | undefined,
	texts: string[],
	deps: ContentSecurityDeps = defaults,
): Promise<void> {
	if (!deps.enabled() || !texts.some((text) => text.trim())) return;
	if (!userId) return;
	const failClosed = process.env.CONTENT_SECURITY_FAIL_MODE === 'closed';
	let openid: string | null;
	try {
		openid = await deps.getOpenid(userId);
	} catch {
		recordAiSignal('content_security_degraded');
		console.error('[content-security] openid lookup failed; skipped');
		if (failClosed) {
			throw Object.assign(new Error('内容安全服务暂不可用，请稍后重试'), {
				status: 503,
				code: 'CONTENT_CHECK_UNAVAILABLE',
			});
		}
		return;
	}
	if (!openid) return;
	for (const text of texts) {
		const chars = Array.from(text.trim());
		for (let start = 0; start < chars.length; start += 2000) {
			let result: CheckResult;
			try {
				result = await deps.check(chars.slice(start, start + 2000).join(''), openid);
			} catch {
				recordAiSignal('content_security_degraded');
				console.error('[content-security] check unavailable; skipped segment');
				if (failClosed) {
					throw Object.assign(new Error('内容安全服务暂不可用，请稍后重试'), {
						status: 503,
						code: 'CONTENT_CHECK_UNAVAILABLE',
					});
				}
				continue;
			}
			if (!result.pass)
				throw Object.assign(new Error('内容涉嫌违规，请修改后重试'), {
					status: 400,
					code: 'CONTENT_BLOCKED',
				});
		}
	}
}

/** 明确违规拦截；故障时按 CONTENT_SECURITY_FAIL_MODE（open=跳过并计数告警，closed=拦截503）处理。 */
export async function assertContentAllowed(
	req: Request,
	texts: string[],
	deps: ContentSecurityDeps = defaults,
): Promise<void> {
	const userId = (req as unknown as { userId?: string }).userId;
	return assertTextAllowedForUser(userId, texts, deps);
}

export function createContentSecurityMiddleware(deps: ContentSecurityDeps = defaults) {
	return (req: Request, _res: Response, next: NextFunction): void => {
		assertContentAllowed(req, extractTexts(req), deps).then(() => next(), next);
	};
}
export const contentSecurityMiddleware = createContentSecurityMiddleware();
