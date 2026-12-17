import { randomUUID } from 'node:crypto';
import { getUserAiUsageSummary } from './ai/quota.js';
import { ChatRepo } from './chat-repo.js';
import { getDatabaseUrl, LOCAL_USER_ID, withRetry } from './db.js';
import { KbRepo } from './kb-repo.js';
import { MemoryRepo } from './memory-repo.js';
import { PlanRepo } from './plans/repo.js';
import type { TodoRepo } from './repo.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function normalizePgUserId(userId: string): string | null {
	if (userId === 'local') return LOCAL_USER_ID;
	return UUID_RE.test(userId) ? userId : null;
}

export type FeedbackCategory = 'bug' | 'ai_quality' | 'feature' | 'privacy' | 'other';

export interface FeedbackEntry {
	id: string;
	category: FeedbackCategory;
	content: string;
	createdAt: string;
}

const VALID_CATEGORIES: readonly FeedbackCategory[] = [
	'bug',
	'ai_quality',
	'feature',
	'privacy',
	'other',
];

const memoryFeedbacks = new Map<string, FeedbackEntry[]>();

function hasPostgres(): boolean {
	return Boolean(getDatabaseUrl());
}

export function checkFeedbackInput(body: Record<string, unknown>): {
	error?: string;
	category?: FeedbackCategory;
	content?: string;
} {
	const category = body.category;
	if (typeof category !== 'string' || !VALID_CATEGORIES.includes(category as FeedbackCategory)) {
		return { error: `category 必须是 ${VALID_CATEGORIES.join(' / ')} 之一` };
	}
	const content = typeof body.content === 'string' ? body.content.trim() : '';
	if (!content || content.length > 1000) {
		return { error: 'content 必须是 1 到 1000 字符的非空内容' };
	}
	return { category: category as FeedbackCategory, content };
}

export async function createUserFeedback(
	userId: string,
	category: FeedbackCategory,
	content: string,
	context?: Record<string, unknown>,
): Promise<FeedbackEntry> {
	const id = randomUUID();
	const createdAt = new Date().toISOString();
	const pgUid = normalizePgUserId(userId);
	if (hasPostgres() && pgUid) {
		const rows = (await withRetry(
			(sql) => sql`
			INSERT INTO user_feedback (id, user_id, category, content, context_json)
			VALUES (${id}::uuid, ${pgUid}::uuid, ${category}, ${content}, ${context ? JSON.stringify(context) : null}::jsonb)
			RETURNING id, category, content, created_at`,
		)) as Array<Record<string, unknown>>;
		const row = rows[0];
		return {
			id: row.id as string,
			category: row.category as FeedbackCategory,
			content: row.content as string,
			createdAt: new Date(row.created_at as string).toISOString(),
		};
	}
	const list = memoryFeedbacks.get(userId) ?? [];
	const entry: FeedbackEntry = { id, category, content, createdAt };
	list.unshift(entry);
	memoryFeedbacks.set(userId, list.slice(0, 100));
	return entry;
}

export async function listUserFeedback(userId: string): Promise<FeedbackEntry[]> {
	const pgUid = normalizePgUserId(userId);
	if (hasPostgres() && pgUid) {
		const rows = (await withRetry(
			(sql) => sql`
			SELECT id, category, content, created_at
			FROM user_feedback
			WHERE user_id = ${pgUid}::uuid
			ORDER BY created_at DESC
			LIMIT 50`,
		)) as Array<Record<string, unknown>>;
		return rows.map((row) => ({
			id: row.id as string,
			category: row.category as FeedbackCategory,
			content: row.content as string,
			createdAt: new Date(row.created_at as string).toISOString(),
		}));
	}
	return [...(memoryFeedbacks.get(userId) ?? [])];
}

export async function unbindWechatAccount(
	userId: string,
): Promise<{ ok: true } | { ok: false; status: number; code: string; error: string }> {
	const pgUid = normalizePgUserId(userId);
	if (!hasPostgres() || !pgUid) {
		return {
			ok: false,
			status: 503,
			code: 'CLOUD_REQUIRED',
			error: '本地存储模式不支持微信绑定管理',
		};
	}
	const rows = (await withRetry(
		(sql) => sql`SELECT password_hash, wx_openid FROM users WHERE id = ${pgUid}::uuid`,
	)) as Array<{ password_hash: string; wx_openid: string | null }>;
	if (rows.length === 0) {
		return { ok: false, status: 404, code: 'USER_NOT_FOUND', error: '用户不存在' };
	}
	if (!rows[0].wx_openid) {
		return { ok: true };
	}
	if (rows[0].password_hash === '__wx_no_password__') {
		return {
			ok: false,
			status: 400,
			code: 'WX_ONLY_ACCOUNT',
			error: '当前为微信专属账号，解除绑定后将无法登录；如需彻底清除数据请使用「注销账号」',
		};
	}
	await withRetry((sql) => sql`UPDATE users SET wx_openid = NULL WHERE id = ${pgUid}::uuid`);
	return { ok: true };
}

export async function exportUserData(
	repo: TodoRepo,
	userId: string,
): Promise<Record<string, unknown>> {
	const [profile, tasks, tags, aiUsage, feedback] = await Promise.all([
		repo.getProfile(userId),
		repo.listTasks(userId),
		repo.listTags(userId),
		getUserAiUsageSummary(userId),
		listUserFeedback(userId),
	]);

	let account: Record<string, unknown> = { id: userId };
	let kbItems: unknown[] = [];
	let memories: unknown[] = [];
	let chatSessions: unknown[] = [];
	let plans: unknown[] = [];
	let executionLogs: unknown[] = [];

	const pgUid = normalizePgUserId(userId);
	if (hasPostgres() && pgUid) {
		const [userRows, kbList, memList, sessions, planList, execRows] = await Promise.all([
			withRetry(
				(sql) =>
					sql`SELECT id, username, created_at, (wx_openid IS NOT NULL) AS wx_bound FROM users WHERE id = ${pgUid}::uuid`,
			) as Promise<Array<Record<string, unknown>>>,
			new KbRepo().list(pgUid).catch(() => []),
			new MemoryRepo().list(pgUid, { limit: 200, includeInactive: true }).catch(() => []),
			new ChatRepo()
				.listSessions(pgUid)
				.then(async (list) =>
					Promise.all(
						list.map(async (session) => ({
							...session,
							messages: await new ChatRepo().listMessages(session.id, { limit: 200 }),
						})),
					),
				)
				.catch(() => []),
			new PlanRepo().list(pgUid).catch(() => []),
			withRetry(
				(sql) =>
					sql`SELECT id, task_id, reason_code, note, day, created_at FROM task_execution_logs WHERE user_id = ${pgUid}::uuid ORDER BY created_at DESC LIMIT 200`,
			).catch(() => []),
		]);
		if (userRows[0]) {
			account = {
				id: userRows[0].id,
				username: userRows[0].username,
				createdAt: new Date(userRows[0].created_at as string).toISOString(),
				wxBound: Boolean(userRows[0].wx_bound),
			};
		}
		kbItems = kbList;
		memories = memList;
		chatSessions = sessions;
		plans = planList;
		executionLogs = execRows as unknown[];
	}

	return {
		exportedAt: new Date().toISOString(),
		schemaVersion: '2026-12',
		aiContentDisclosure:
			'所有由 AI 生成的任务草稿、目标计划、对话回复、每日聚焦及复盘均已标识来源，请核实后采纳。',
		account,
		profile,
		tasks,
		tags,
		kbItems,
		memories,
		chatSessions,
		plans,
		executionLogs,
		feedback,
		aiUsageSummary: aiUsage,
	};
}

export function purgeMemoryFeedbackForTests(userId?: string): void {
	if (userId) memoryFeedbacks.delete(userId);
	else memoryFeedbacks.clear();
}
