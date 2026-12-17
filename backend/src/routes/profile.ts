/**
 * 二期阶段 1：个人信息 + 自带百炼 Key 路由（挂在 /api/profile，requireAuth 前置）。
 * - GET /         个人信息 + 钥匙掩码（永不回显明文）
 * - PATCH /       displayName / motto / avatar（PATCH 语义：键存在才更新，null 清除）
 * - GET /avatar   解 base64 回原图（带私有缓存头）；无头像 204
 * - PUT /api-key  实测校验后加密落库；错钥匙 400、连不上 502、缺主密钥 503
 * - DELETE /api-key 清除钥匙 204
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import {
	checkFeedbackInput,
	createUserFeedback,
	exportUserData,
	listUserFeedback,
	purgeMemoryFeedbackForTests,
} from '../account-ops.js';
import { anonymizeUserQuotaLedger, getUserAiUsageSummary } from '../ai/quota.js';
import { decryptKey, encryptKey, maskKey } from '../ai/secrets.js';
import { clearAuthCookie } from '../auth.js';
import { clearMemoryExecutionLogsForTests } from '../execution-assistant.js';
import { readBody } from '../http.js';
import type { ProfileUpdateFields, TodoRepo } from '../repo.js';

const DISPLAY_NAME_MAX = 30;
const MOTTO_MAX = 100;
/** avatar dataUrl 总长上限（约 146KB 原图），同时也是 express.json 512kb 解析限额之内 */
const AVATAR_MAX_LENGTH = 200_000;
const AVATAR_DATA_URL_PREFIXES = ['data:image/jpeg;base64,', 'data:image/png;base64,'];

const API_KEY_MAX_LENGTH = 128;
/** 钥匙实测校验超时 */
const KEY_VERIFY_TIMEOUT_MS = 5_000;
const DEFAULT_DASHSCOPE_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

function requestUserId(req: Request): string {
	return (req as unknown as { userId: string }).userId;
}

/** 组装 GET / 的统一响应体（解密失败按未配置，自愈引导重填） */
async function buildProfilePayload(
	repo: TodoRepo,
	userId: string,
): Promise<Record<string, unknown>> {
	const [profile, enc] = await Promise.all([
		repo.getProfile(userId),
		repo.getEncryptedAiKey(userId),
	]);
	const plain = decryptKey(enc);
	return {
		displayName: profile?.displayName ?? null,
		motto: profile?.motto ?? null,
		hasAvatar: profile?.hasAvatar ?? false,
		aiKey: {
			configured: plain !== null,
			masked: plain !== null ? maskKey(plain) : null,
		},
	};
}

/** PATCH 请求体逐字段校验：返回错误文案或合法 patch（只带出现的键） */
function validatePatch(body: Record<string, unknown>): {
	error?: string;
	patch?: ProfileUpdateFields;
} {
	const patch: ProfileUpdateFields = {};

	if ('displayName' in body) {
		const v = body.displayName;
		if (v === null) {
			patch.displayName = null;
		} else if (typeof v !== 'string' || v.trim() === '') {
			return { error: 'displayName 不能是空的（牛马总得有个名号吧）' };
		} else if (v.length > DISPLAY_NAME_MAX) {
			return { error: `displayName 太长了，${DISPLAY_NAME_MAX} 字以内` };
		} else {
			patch.displayName = v;
		}
	}

	if ('motto' in body) {
		const v = body.motto;
		if (v === null) {
			patch.motto = null;
		} else if (typeof v !== 'string') {
			return { error: 'motto 得是字符串' };
		} else if (v.length > MOTTO_MAX) {
			return { error: `motto 太长了，${MOTTO_MAX} 字以内` };
		} else {
			patch.motto = v;
		}
	}

	if ('avatar' in body) {
		const v = body.avatar;
		if (v === null) {
			patch.avatar = null;
		} else if (
			typeof v !== 'string' ||
			!AVATAR_DATA_URL_PREFIXES.some((prefix) => v.startsWith(prefix))
		) {
			return {
				error: 'avatar 必须是 data:image/jpeg;base64, 或 data:image/png;base64, 开头的图',
			};
		} else if (v.length > AVATAR_MAX_LENGTH) {
			return { error: `avatar 太大了，换成小一点的图吧（≤${AVATAR_MAX_LENGTH} 字符）` };
		} else {
			patch.avatar = v;
		}
	}

	return { patch };
}

/** PUT /api-key 的实测校验：拿钥匙真敲一次百炼的门（列模型接口，最便宜） */
async function verifyKeyLive(key: string): Promise<'ok' | 'invalid' | 'unreachable'> {
	const baseUrl = (process.env.DASHSCOPE_BASE_URL ?? DEFAULT_DASHSCOPE_BASE_URL).replace(
		/\/+$/,
		'',
	);
	try {
		const res = await fetch(`${baseUrl}/models`, {
			headers: { Authorization: `Bearer ${key}` },
			signal: AbortSignal.timeout(KEY_VERIFY_TIMEOUT_MS),
		});
		if (res.status === 200) return 'ok';
		if (res.status === 401 || res.status === 403) return 'invalid';
		return 'unreachable';
	} catch {
		return 'unreachable';
	}
}

export function createProfileRouter(repo: TodoRepo): Router {
	const router = Router();

	const wrap =
		(handler: (req: Request, res: Response) => Promise<void>) =>
		(req: Request, res: Response, next: NextFunction) => {
			handler(req, res).catch(next);
		};

	// GET /api/profile —— 个人信息 + 钥匙掩码
	router.get(
		'/',
		wrap(async (req: Request, res: Response) => {
			res.json(await buildProfilePayload(repo, requestUserId(req)));
		}),
	);

	// PATCH /api/profile —— 逐字段更新（键存在才更新，null 清除）
	router.patch(
		'/',
		wrap(async (req: Request, res: Response) => {
			const body = readBody(req);
			const { error, patch } = validatePatch(body);
			if (error) {
				res.status(400).json({ error });
				return;
			}
			await repo.updateProfile(requestUserId(req), patch ?? {});
			res.json(await buildProfilePayload(repo, requestUserId(req)));
		}),
	);

	// GET /api/profile/avatar —— 解 base64 回原图；无头像 204
	router.get(
		'/avatar',
		wrap(async (req: Request, res: Response) => {
			const dataUrl = await repo.getAvatar(requestUserId(req));
			if (!dataUrl) {
				res.status(204).end();
				return;
			}
			const isJpeg = dataUrl.startsWith(AVATAR_DATA_URL_PREFIXES[0]);
			const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
			res.setHeader('Content-Type', isJpeg ? 'image/jpeg' : 'image/png');
			res.setHeader('Cache-Control', 'private, max-age=86400');
			res.end(Buffer.from(base64, 'base64'));
		}),
	);

	// PUT /api/profile/api-key —— 格式校验 → 实测校验 → 加密落库
	router.put(
		'/api-key',
		wrap(async (req: Request, res: Response) => {
			const body = readBody(req);
			const raw = body.key;
			const key = typeof raw === 'string' ? raw.trim() : '';
			if (key === '' || !key.startsWith('sk-') || key.length > API_KEY_MAX_LENGTH) {
				res.status(400).json({
					error: `key 得是 sk- 开头、不超过 ${API_KEY_MAX_LENGTH} 字符的百炼密钥`,
				});
				return;
			}

			const verdict = await verifyKeyLive(key);
			if (verdict === 'invalid') {
				res.status(400).json({ error: '密钥无效，去百炼控制台核对' });
				return;
			}
			if (verdict === 'unreachable') {
				res.status(502).json({ error: '连不上百炼，稍后再试' });
				return;
			}

			// encryptKey 在主密钥缺失时抛 503 语义错误（统一错误中间件收敛，绝不明文落库）
			await repo.setEncryptedAiKey(requestUserId(req), encryptKey(key));
			res.status(201).json({ configured: true, masked: maskKey(key) });
		}),
	);

	// DELETE /api/profile/api-key —— 清除钥匙
	router.delete(
		'/api-key',
		wrap(async (req: Request, res: Response) => {
			await repo.setEncryptedAiKey(requestUserId(req), null);
			res.status(204).end();
		}),
	);

	// GET /api/profile/ai-usage —— 今日模型调用次数、共享额度与费用统计
	router.get(
		'/ai-usage',
		wrap(async (req: Request, res: Response) => {
			res.json(await getUserAiUsageSummary(requestUserId(req)));
		}),
	);

	// GET /api/profile/export —— 导出全部个人数据（JSON 格式）
	router.get(
		'/export',
		wrap(async (req: Request, res: Response) => {
			const payload = await exportUserData(repo, requestUserId(req));
			res.setHeader('Content-Disposition', 'attachment; filename="todo-data-export.json"');
			res.json(payload);
		}),
	);

	// GET /api/profile/feedback —— 个人历史反馈列表
	router.get(
		'/feedback',
		wrap(async (req: Request, res: Response) => {
			res.json({ items: await listUserFeedback(requestUserId(req)) });
		}),
	);

	// POST /api/profile/feedback —— 提交应用内反馈
	router.post(
		'/feedback',
		wrap(async (req: Request, res: Response) => {
			const body = readBody(req);
			const parsed = checkFeedbackInput(body);
			if (parsed.error || !parsed.category || !parsed.content) {
				res.status(400).json({ error: parsed.error ?? '反馈内容不合法' });
				return;
			}
			const context =
				body.context && typeof body.context === 'object' && !Array.isArray(body.context)
					? (body.context as Record<string, unknown>)
					: undefined;
			const created = await createUserFeedback(
				requestUserId(req),
				parsed.category,
				parsed.content,
				context,
			);
			res.status(201).json(created);
		}),
	);

	// DELETE /api/profile/account —— 账号注销与全量个人数据清理（不可撤销）
	router.delete(
		'/account',
		wrap(async (req: Request, res: Response) => {
			const body = readBody(req);
			if (body.confirm !== 'DELETE') {
				res.status(400).json({ error: '请传 confirm: "DELETE" 以确认永久注销账号' });
				return;
			}
			const uid = requestUserId(req);
			const deleted = await repo.deleteAccount(uid);
			purgeMemoryFeedbackForTests(uid);
			clearMemoryExecutionLogsForTests(uid);
			anonymizeUserQuotaLedger(uid);
			if (!deleted) {
				res.status(404).json({ error: '账号不存在或无法注销' });
				return;
			}
			clearAuthCookie(res);
			res.json({ deleted: true });
		}),
	);

	return router;
}
