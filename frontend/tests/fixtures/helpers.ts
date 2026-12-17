import type { KbItem, Tag, Task } from '@todo/shared';

/**
 * 任务 #57 三画像离线冒烟夹具的公共助手。
 * 手法沿用 tests/client.test.ts：mock globalThis.fetch + try/finally 还原，
 * 全离线、零后端/零 DB/零网络。所有响应形状均逐字核实自真实实现：
 * - shared/src/index.ts（Task/Tag/KbItem/AiDraftTask/Recurrence…）
 * - backend/src/routes/{tasks,tags,kb,ai,chat}.ts 的 res.json 形状（只读核对，未改动）
 * - backend/src/repo.ts toTask()：每日任务派生 completed/doneToday/streak，
 *   一次性任务响应体逐字节不含 doneToday/streak 两键
 */

/** 极简 Response 替身：request<T>() / sendSSE 只读 status / ok / json() */
export function fakeResponse(status: number, body: unknown, opts: { jsonThrows?: boolean } = {}) {
	return {
		status,
		ok: status >= 200 && status < 300,
		async json() {
			if (opts.jsonThrows) throw new Error('not json');
			return body;
		},
	};
}

/** 一次被 mock 捕获的请求记录（url 含 query，body 已 JSON.parse） */
export interface RecordedCall {
	method: string;
	url: string;
	body?: unknown;
}

export type RouteHandler = (call: RecordedCall) => unknown | Promise<unknown>;

/**
 * 路由式 fetch mock：按 `METHOD /path`（不含 query）精确匹配 routes 表，未命中回退 fallback，
 * 都没有则抛错（让测试立刻暴露臆造的 URL）。返回还原函数，务必 try/finally 调用。
 */
export function mockRouter(
	routes: Record<string, RouteHandler>,
	fallback?: RouteHandler,
): { restore: () => void; calls: RecordedCall[] } {
	const calls: RecordedCall[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: unknown }) => {
		const url = String(input);
		const method = (init?.method ?? 'GET').toUpperCase();
		const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
		const path = url.split('?')[0];
		const call: RecordedCall = { method, url, ...(body !== undefined ? { body } : {}) };
		calls.push(call);
		const handler = routes[`${method} ${path}`] ?? fallback;
		if (!handler) throw new Error(`mock 路由未命中：${method} ${path}`);
		return handler(call);
	}) as unknown as typeof fetch;
	return {
		restore: () => {
			globalThis.fetch = original;
		},
		calls,
	};
}

/** 相对今天（本地时区）偏移 n 天的 'YYYY-MM-DD'；n 为负即过去。与 dueDate 契约格式一致 */
export function daysFromNow(n: number): string {
	const d = new Date(Date.now() + n * 86_400_000);
	const mm = String(d.getMonth() + 1).padStart(2, '0');
	const dd = String(d.getDate()).padStart(2, '0');
	return `${d.getFullYear()}-${mm}-${dd}`;
}

/** 相对现在偏移 n 小时的 ISO 时间戳（createdAt/updatedAt/lastActiveAt 用） */
export function hoursAgoIso(n: number): string {
	return new Date(Date.now() - n * 3_600_000).toISOString();
}

/**
 * 按后端 repo.ts toTask() 的真实形状构造 Task：
 * 一次性任务逐字节不含 doneToday/streak 两键；每日任务三派生键齐全。
 */
export function onceTask(partial: Partial<Task> & { id: string; title: string }): Task {
	return {
		completed: false,
		priority: 'medium',
		tagIds: [],
		createdAt: hoursAgoIso(1),
		updatedAt: hoursAgoIso(1),
		recurrence: 'once',
		...partial,
	} as Task;
}

export function dailyTask(
	partial: Partial<Task> & { id: string; title: string; doneToday: boolean; streak: number },
): Task {
	const { doneToday, streak, ...rest } = partial;
	return {
		completed: doneToday, // 每日任务 completed 是纯派生量 = doneToday（repo.ts toTask）
		priority: 'medium',
		tagIds: [],
		createdAt: hoursAgoIso(1),
		updatedAt: hoursAgoIso(1),
		recurrence: 'daily',
		doneToday,
		streak,
		...rest,
	} as Task;
}

export function tag(partial: Partial<Tag> & { id: string; name: string }): Tag {
	return { createdAt: hoursAgoIso(24), ...partial } as Tag;
}

export function kbItem(
	partial: Partial<KbItem> & { id: string; content: string; source: KbItem['source'] },
): KbItem {
	return { createdAt: hoursAgoIso(2), ...partial } as KbItem;
}
