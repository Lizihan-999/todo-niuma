import type {
	AiDraftTask,
	AiKeyInfo,
	AuthUser,
	KbCreateInput,
	KbItem,
	KbSource,
	LoginInput,
	ProfilePatch,
	RegisterInput,
	SortOrder,
	Tag,
	TagCreateInput,
	TagUpdateInput,
	Task,
	TaskCreateInput,
	TaskSortKey,
	TaskUpdateInput,
	UserProfile,
} from '@todo/shared';

/** 后端错误统一为 { error: string } + 4xx，这里抛出携带该文案的错误 */
export class ApiError extends Error {
	readonly status: number;
	/** 后端业务码（如 402 AI_KEY_REQUIRED / 400 AI_KEY_INVALID），无则 undefined */
	readonly code?: string;

	constructor(message: string, status: number, code?: string) {
		super(message);
		this.name = 'ApiError';
		this.status = status;
		this.code = code;
	}

	/** 401 = 未登录 / 登录失效，供上层触发回登录态 */
	get isUnauthorized(): boolean {
		return this.status === 401;
	}
}

/** 判断任意错误是否为 401 登录失效：业务请求统一用它决定是否回登录页 */
export function isUnauthorizedError(err: unknown): boolean {
	return err instanceof ApiError && err.isUnauthorized;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
	const res = await fetch(url, {
		...init,
		// 凭证是 httpOnly cookie：前端不存任何 token，靠浏览器自动携带；显式声明保证各场景都带上
		credentials: 'include',
		headers: init?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
	});

	// 204 无响应体，直接返回
	if (res.status === 204) {
		return undefined as T;
	}

	let data: unknown;
	try {
		data = await res.json();
	} catch {
		if (res.ok) {
			// 成功响应必须是合法 JSON：解析失败说明后端异常，抛出而不是吞成 null
			throw new ApiError('响应不是合法 JSON', res.status);
		}
		// 错误响应解析失败时置 null，交给下方统一错误文案处理
		data = null;
	}

	if (!res.ok) {
		const message =
			data !== null && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
				? ((data as { error: string }).error as string)
				: `请求翻车了（${res.status}）`;
		// 业务码（AI_KEY_REQUIRED / AI_KEY_INVALID 等）从响应体透传，供上层分流处理
		const rawCode =
			data !== null && typeof data === 'object' ? (data as { code?: unknown }).code : undefined;
		throw new ApiError(message, res.status, typeof rawCode === 'string' ? rawCode : undefined);
	}

	return data as T;
}

export interface TaskQuery {
	tagId?: string;
	completed?: boolean;
	sortBy?: TaskSortKey;
	order?: SortOrder;
}

export const taskApi = {
	list(query: TaskQuery = {}): Promise<Task[]> {
		const params = new URLSearchParams();
		if (query.tagId) params.set('tagId', query.tagId);
		if (query.completed !== undefined) params.set('completed', String(query.completed));
		if (query.sortBy) params.set('sortBy', query.sortBy);
		if (query.order) params.set('order', query.order);
		const qs = params.toString();
		return request<Task[]>(`/api/tasks${qs ? `?${qs}` : ''}`);
	},

	create(input: TaskCreateInput): Promise<Task> {
		return request<Task>('/api/tasks', {
			method: 'POST',
			body: JSON.stringify(input),
		});
	},

	update(id: string, input: TaskUpdateInput): Promise<Task> {
		return request<Task>(`/api/tasks/${id}`, {
			method: 'PATCH',
			body: JSON.stringify(input),
		});
	},

	remove(id: string): Promise<void> {
		return request<void>(`/api/tasks/${id}`, { method: 'DELETE' });
	},

	/** AI 一期批量入库：任一非法整体 400（后端指明第几条），上限 20 条 */
	batch(tasks: TaskCreateInput[]): Promise<Task[]> {
		return request<Task[]>('/api/tasks/batch', {
			method: 'POST',
			body: JSON.stringify({ tasks }),
		});
	},
};

export const tagApi = {
	list(): Promise<Tag[]> {
		return request<Tag[]>('/api/tags');
	},

	create(input: TagCreateInput): Promise<Tag> {
		return request<Tag>('/api/tags', {
			method: 'POST',
			body: JSON.stringify(input),
		});
	},

	update(id: string, input: TagUpdateInput): Promise<Tag> {
		return request<Tag>(`/api/tags/${id}`, {
			method: 'PATCH',
			body: JSON.stringify(input),
		});
	},

	remove(id: string): Promise<void> {
		return request<void>(`/api/tags/${id}`, { method: 'DELETE' });
	},
};

/** 鉴权接口：凭证全部走 httpOnly cookie，前端不落任何 token */
export const authApi = {
	/** 注册即登录：后端 201 返回 { user } 并已 Set-Cookie */
	async register(input: RegisterInput): Promise<AuthUser> {
		const data = await request<{ user: AuthUser }>('/api/auth/register', {
			method: 'POST',
			body: JSON.stringify(input),
		});
		return data.user;
	},

	async login(input: LoginInput): Promise<AuthUser> {
		const data = await request<{ user: AuthUser }>('/api/auth/login', {
			method: 'POST',
			body: JSON.stringify(input),
		});
		return data.user;
	},

	logout(): Promise<void> {
		return request<void>('/api/auth/logout', { method: 'POST' });
	},

	/** 探测当前登录态：401 → 未登录（返回 null），其余错误照常抛出 */
	async me(): Promise<AuthUser | null> {
		try {
			const data = await request<{ user: AuthUser }>('/api/auth/me');
			return data.user;
		} catch (err) {
			if (isUnauthorizedError(err)) return null;
			throw err;
		}
	},
};

/* ---------------- AI 军师接口（一期） ---------------- */

/** 模型白名单 + 默认档：额度切换时后端会换默认档 */
export interface AiModelCatalog {
	text: { options: string[]; default: string };
	vision: { options: string[]; default: string };
}

/** 拆解/识图产出：草稿条目 + 军师点评 + 被丢弃条数 */
export interface AiParseResult {
	items: AiDraftTask[];
	reply: string;
	dropped: number;
	/** 三期加性变更：识图时后端附带上读出的文字全文，仅 parse-image 可能有、容忍缺失 */
	readText?: string;
}

export interface AiRankEntry {
	id: string;
	reason: string;
}

export interface AiRankResult {
	ranking: AiRankEntry[];
	truncated: boolean;
}

export const aiApi = {
	models(): Promise<AiModelCatalog> {
		return request<AiModelCatalog>('/api/ai/models');
	},

	parseText(input: { text: string; model?: string }): Promise<AiParseResult> {
		return request<AiParseResult>('/api/ai/parse-text', {
			method: 'POST',
			body: JSON.stringify(input),
		});
	},

	parseImage(input: { image: string; model?: string }): Promise<AiParseResult> {
		return request<AiParseResult>('/api/ai/parse-image', {
			method: 'POST',
			body: JSON.stringify(input),
		});
	},

	/** 排班：服务端直接读当前用户未完成任务 */
	rank(input: { model?: string } = {}): Promise<AiRankResult> {
		return request<AiRankResult>('/api/ai/rank', {
			method: 'POST',
			body: JSON.stringify(input),
		});
	},
};

/* ---------------- 二期：个人信息 + 自带军师密钥 ---------------- */

export const profileApi = {
	/** 个人信息 + 钥匙掩码；401 由调用方按登录失效处理 */
	get(): Promise<UserProfile> {
		return request<UserProfile>('/api/profile');
	},

	/** PATCH 语义：键存在才更新，显式 null 清除；后端回全量档案 */
	update(patch: ProfilePatch): Promise<UserProfile> {
		return request<UserProfile>('/api/profile', {
			method: 'PATCH',
			body: JSON.stringify(patch),
		});
	},

	/** 配置/更换钥匙：后端实测后才 201，仅回掩码（400 无效/502 连不上/503 缺主密钥） */
	setApiKey(key: string): Promise<AiKeyInfo> {
		return request<AiKeyInfo>('/api/profile/api-key', {
			method: 'PUT',
			body: JSON.stringify({ key }),
		});
	},

	deleteApiKey(): Promise<void> {
		return request<void>('/api/profile/api-key', { method: 'DELETE' });
	},
};

/* ---------------- 三期：个人知识库 ---------------- */
/* 类型来自 @todo/shared（后端已同步，与三期契约逐字一致）：KbSource/KbItem/KbCreateInput */

/** 批量入库结果：items 实际落库条目，deduped 被去重跳过的条数 */
export interface KbBatchResult {
	items: KbItem[];
	deduped: number;
}

export const kbApi = {
	/** 列表；带 q 走语义检索（后端检索失败降级关键词） */
	async list(q?: string): Promise<KbItem[]> {
		const qs = q ? `?q=${encodeURIComponent(q)}` : '';
		const data = await request<{ items: KbItem[] }>(`/api/kb/items${qs}`);
		return data.items;
	},

	/** 单条创建：409 内容重复；402 无钥匙（AI_KEY_REQUIRED）；400 校验或配额（>500 条） */
	create(input: KbCreateInput): Promise<KbItem> {
		return request<KbItem>('/api/kb/items', {
			method: 'POST',
			body: JSON.stringify(input),
		});
	},

	/** 批量创建（≤20 条）：重复条目不入库由 deduped 告知；400 指明第几条 */
	createBatch(items: KbCreateInput[]): Promise<KbBatchResult> {
		return request<KbBatchResult>('/api/kb/items/batch', {
			method: 'POST',
			body: JSON.stringify({ items }),
		});
	},

	remove(id: string): Promise<void> {
		return request<void>(`/api/kb/items/${id}`, { method: 'DELETE' });
	},
};