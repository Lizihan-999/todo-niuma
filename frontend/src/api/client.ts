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

/** signal 为修复轮 C8 加性参数：默认 undefined，既有调用方零行为变化；传入时透传 fetch 支持中途 abort */
async function request<T>(url: string, init?: RequestInit, signal?: AbortSignal): Promise<T> {
	const res = await fetch(url, {
		...init,
		// 凭证是 httpOnly cookie：前端不存任何 token，靠浏览器自动携带；显式声明保证各场景都带上
		credentials: 'include',
		headers: init?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
		signal,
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

/**
 * C-2: 为既有端点统一注入 15s 超时，防止 Vercel maxDuration=300 外溢导致用户面对超长 spinner。
 * 若调用方已传入 signal，使用 AbortSignal.any 合并（任一触发即 abort）；
 * AbortSignal.any 兼容 Chrome 116+ / Firefox 124+ / Safari 17.4+（本项目目标浏览器均覆盖）。
 * chatApi（SSE 长连接）不走此超时。
 */
function withTimeout(outerSignal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(15_000);
	if (!outerSignal) return timeout;
	return AbortSignal.any([outerSignal, timeout]);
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
		return request<Task[]>(`/api/tasks${qs ? `?${qs}` : ''}`, undefined, withTimeout());
	},

	create(input: TaskCreateInput): Promise<Task> {
		return request<Task>('/api/tasks', {
			method: 'POST',
			body: JSON.stringify(input),
		}, withTimeout());
	},

	update(id: string, input: TaskUpdateInput): Promise<Task> {
		return request<Task>(`/api/tasks/${id}`, {
			method: 'PATCH',
			body: JSON.stringify(input),
		}, withTimeout());
	},

	remove(id: string): Promise<void> {
		return request<void>(`/api/tasks/${id}`, { method: 'DELETE' }, withTimeout());
	},

	/** AI 一期批量入库：任一非法整体 400（后端指明第几条），上限 20 条 */
	batch(tasks: TaskCreateInput[]): Promise<Task[]> {
		return request<Task[]>('/api/tasks/batch', {
			method: 'POST',
			body: JSON.stringify({ tasks }),
		}, withTimeout());
	},
};

export const tagApi = {
	list(): Promise<Tag[]> {
		return request<Tag[]>('/api/tags', undefined, withTimeout());
	},

	create(input: TagCreateInput): Promise<Tag> {
		return request<Tag>('/api/tags', {
			method: 'POST',
			body: JSON.stringify(input),
		}, withTimeout());
	},

	update(id: string, input: TagUpdateInput): Promise<Tag> {
		return request<Tag>(`/api/tags/${id}`, {
			method: 'PATCH',
			body: JSON.stringify(input),
		}, withTimeout());
	},

	remove(id: string): Promise<void> {
		return request<void>(`/api/tags/${id}`, { method: 'DELETE' }, withTimeout());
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

/** 四期阶段7：语音转写响应（识别为空回 text: ''，不是错误） */
export interface AiTranscribeResult {
	text: string;
}

export const aiApi = {
	models(): Promise<AiModelCatalog> {
		return request<AiModelCatalog>('/api/ai/models', undefined, withTimeout());
	},

	parseText(input: { text: string; model?: string }): Promise<AiParseResult> {
		return request<AiParseResult>('/api/ai/parse-text', {
			method: 'POST',
			body: JSON.stringify(input),
		}, withTimeout());
	},

	parseImage(input: { image: string; model?: string }): Promise<AiParseResult> {
		return request<AiParseResult>('/api/ai/parse-image', {
			method: 'POST',
			body: JSON.stringify(input),
		}, withTimeout());
	},

	/** 排班：服务端直接读当前用户未完成任务 */
	rank(input: { model?: string } = {}): Promise<AiRankResult> {
		return request<AiRankResult>('/api/ai/rank', {
			method: 'POST',
			body: JSON.stringify(input),
		}, withTimeout());
	},

	/**
	 * 四期阶段7 语音转写：audio = 16kHz/mono/16bit WAV 的 base64（≤60 秒）。
	 * 400 音频非法/超长/模型越界（含 AI_KEY_INVALID 钥匙被上游拒）；402 AI_KEY_REQUIRED 无钥匙；
	 * 503 上游异常或 AI_ASR=off；504 上游超时。全部沿用既有错误语义，调用方按既有 fail() 分流。
	 */
	transcribe(input: { audio: string; model?: string }, signal?: AbortSignal): Promise<AiTranscribeResult> {
		return request<AiTranscribeResult>(
			'/api/ai/transcribe',
			{
				method: 'POST',
				body: JSON.stringify(input),
			},
			withTimeout(signal),
		);
	},
};

/* ---------------- 二期：个人信息 + 自带军师密钥 ---------------- */

export const profileApi = {
	/** 个人信息 + 钥匙掩码；401 由调用方按登录失效处理 */
	get(): Promise<UserProfile> {
		return request<UserProfile>('/api/profile', undefined, withTimeout());
	},

	/** PATCH 语义：键存在才更新，显式 null 清除；后端回全量档案 */
	update(patch: ProfilePatch): Promise<UserProfile> {
		return request<UserProfile>('/api/profile', {
			method: 'PATCH',
			body: JSON.stringify(patch),
		}, withTimeout());
	},

	/** 配置/更换钥匙：后端实测后才 201，仅回掩码（400 无效/502 连不上/503 缺主密钥） */
	setApiKey(key: string): Promise<AiKeyInfo> {
		return request<AiKeyInfo>('/api/profile/api-key', {
			method: 'PUT',
			body: JSON.stringify({ key }),
		}, withTimeout());
	},

	deleteApiKey(): Promise<void> {
		return request<void>('/api/profile/api-key', { method: 'DELETE' }, withTimeout());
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
		const data = await request<{ items: KbItem[] }>(`/api/kb/items${qs}`, undefined, withTimeout());
		return data.items;
	},

	/** 单条创建：409 内容重复；402 无钥匙（AI_KEY_REQUIRED）；400 校验或配额（>500 条） */
	create(input: KbCreateInput): Promise<KbItem> {
		return request<KbItem>('/api/kb/items', {
			method: 'POST',
			body: JSON.stringify(input),
		}, withTimeout());
	},

	/** 批量创建（≤20 条）：重复条目不入库由 deduped 告知；400 指明第几条 */
	createBatch(items: KbCreateInput[]): Promise<KbBatchResult> {
		return request<KbBatchResult>('/api/kb/items/batch', {
			method: 'POST',
			body: JSON.stringify({ items }),
		}, withTimeout());
	},

	remove(id: string): Promise<void> {
		return request<void>(`/api/kb/items/${id}`, { method: 'DELETE' }, withTimeout());
	},
};
/* ---------------- 四期：陪伴面板 Chat ---------------- */

/**
 * 会话契约（修复轮 C9）：与后端 chat-repo.ts toSession() 逐字段对齐——
 * { id, title: string|null, summary: string|null, msgCount, lastActiveAt }。
 * 旧声明里的 createdAt/updatedAt 是虚构字段（后端从不返回），已删除。
 */
export interface ChatSession {
	id: string;
	title: string | null;
	summary: string | null;
	msgCount: number;
	lastActiveAt: string;
}

/**
 * 消息契约（修复轮 C9）：与后端 chat-repo.ts toMessage() 对齐——
 * 后端返回 toolCalls（JSONB，可能为 null）、sessionId、tokensIn/tokensOut（可能为 null），
 * 且从不返回 toolName（工具名在 tool 行 content 的 JSON 里，由 ChatPanel 解析）。
 * 本地乐观插入的消息没有 sessionId/tokens，故这三项声明为可选。
 */
export interface ChatMessage {
	id: string;
	sessionId?: string;
	role: 'user' | 'assistant' | 'tool';
	content: string;
	toolCalls?: unknown[] | null;
	tokensIn?: number | null;
	tokensOut?: number | null;
	createdAt: string;
}

export interface ChatToolTrace {
	name: string;
	args?: unknown;
	ok: boolean;
	brief?: string;
}

export interface ChatUsage {
	prompt_tokens: number;
	completion_tokens: number;
	/** C10-1 加性：末轮实际使用的模型 id（后端 done 帧 / JSON 模式均携带） */
	model?: string;
}

export interface ChatSendInput {
	sessionId?: string;
	message: string;
	model?: string;
}

/** JSON 模式（AGENT_STREAM=off）完整响应 */
export interface ChatJsonReply {
	sessionId: string;
	reply: string;
	toolTrace: ChatToolTrace[];
	usage: ChatUsage;
}

/* ---------------- 四期阶段6：主动关怀（懒触发） ---------------- */

/** 关怀统计三项：逾期数 / 今日待办 / 近 7 日有更新（有动静）的已完成任务数——修复轮 C9 口径修正，非严格"本周完成" */
export interface CareStats {
	overdue: number;
	today: number;
	doneWeek: number;
}

/** 关怀留言载荷：文案 + 统计 + 生成时间（ISO） */
export interface CarePayload {
	message: string;
	stats: CareStats;
	generatedAt: string;
}

/** GET /api/chat/care 响应体：命中缓存 / 失败静默时 care 为 null */
export interface CareResponse {
	care: CarePayload | null;
}

/** 四期阶段7：会话累计 token 用量（后端 GET /sessions/:id 的加性顶层字段） */
export interface SessionUsage {
	tokensIn: number;
	tokensOut: number;
	/** C10-1 加性：本轮实际模型 id（来自 SSE done / JSON 路径；getSession SQL SUM 天然不含，留 undefined） */
	model?: string;
}

/**
 * GET /api/chat/sessions/:id 响应体。
 * 后端把会话字段展开在顶层（{ ...session, messages, usage }），故这里保留可选的 session 包裹位
 * 以兼容历史声明，并用索引签名承接展开的会话字段；usage 为四期阶段7 加性字段，缺失容忍。
 */
export interface ChatSessionDetail {
	session?: ChatSession;
	messages: ChatMessage[];
	usage?: SessionUsage;
	[key: string]: unknown;
}

/* ---------------- C10-2：用户画像记忆 ---------------- */

/** 记忆类型（逐字照抄 backend/src/memory-repo.ts L33-38） */
export interface UserMemory {
	id: string;
	kind: 'fact' | 'preference' | 'observation' | 'recap';
	content: string;
	confidence: number | null;
	createdAt: string;
}

export const chatApi = {
	/**
	 * 会话列表（最近活跃倒序）。
	 * 四期阶段7 修复：后端 GET /api/chat/sessions 返回的是**裸数组**（阶段4 契约），
	 * { sessions } 包裹形态仅作防御性兼容。
	 * 修复轮 C9：删除旧三级兜底（updatedAt ?? lastActiveAt ?? createdAt，其中两级是虚构字段），
	 * 只做 snake_case 防御性归一（last_active_at → lastActiveAt）；后端真相 = chat-repo toSession 恒回 lastActiveAt。
	 */
	async listSessions(): Promise<ChatSession[]> {
		const data = await request<ChatSession[] | { sessions?: ChatSession[] }>('/api/chat/sessions');
		const list = Array.isArray(data) ? data : (data.sessions ?? []);
		return list.map((s) => {
			const snake = s as ChatSession & { last_active_at?: string };
			return { ...s, lastActiveAt: snake.last_active_at ?? snake.lastActiveAt };
		});
	},

	/**
	 * 单会话详情 + 最近 40 条消息（时间正序）。
	 * 四期阶段7 加性变更：顶层多一个 usage（会话累计 token），既有字段与调用方式不变。
	 */
	async getSession(id: string): Promise<ChatSessionDetail> {
		return request<ChatSessionDetail>(`/api/chat/sessions/${id}`);
	},

	/** 删除会话 */
	deleteSession(id: string): Promise<void> {
		return request<void>(`/api/chat/sessions/${id}`, { method: 'DELETE' });
	},

	/**
	 * SSE 发送（原生 fetch，不走 request 封装）：
	 * 流开启前错误以普通 JSON 返回（400/402/404/503），抛 ApiError；
	 * 流开启后返回 Response 供调用方手工读 ReadableStream。
	 * JSON 模式（AGENT_STREAM=off）：200 + application/json，也返回 Response 由调用方判 ct。
	 */
	async sendSSE(input: ChatSendInput, signal?: AbortSignal): Promise<Response> {
		const res = await fetch('/api/chat/send', {
			method: 'POST',
			credentials: 'include',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(input),
			signal,
		});
		// 流开启前的错误：!ok → 按普通 JSON 错误处理
		if (!res.ok) {
			let data: unknown = null;
			try { data = await res.json(); } catch { /* 解析失败置 null */ }
			const message =
				data !== null && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
					? (data as { error: string }).error
					: `请求翻车了（${res.status}）`;
			const rawCode = data !== null && typeof data === 'object' ? (data as { code?: unknown }).code : undefined;
			throw new ApiError(message, res.status, typeof rawCode === 'string' ? rawCode : undefined);
		}
		return res;
	},

	/** 主动关怀（懒触发）：任何网络 / 非 200 异常一律吞成 null，绝不向上抛（被动增益，不打扰用户） */
	async getCare(): Promise<CarePayload | null> {
		try {
			const data = await request<CareResponse>('/api/chat/care');
			return data.care ?? null;
		} catch {
			return null;
		}
	},

	/** C10-2：记忆列表（GET /api/chat/memories，limit 50） */
	listMemories(): Promise<UserMemory[]> {
		return request<UserMemory[]>('/api/chat/memories');
	},

	/** C10-2：删一条记忆（DELETE /api/chat/memories/:id，204 无 body，仿 deleteSession） */
	deleteMemory(id: string): Promise<void> {
		return request<void>(`/api/chat/memories/${id}`, { method: 'DELETE' });
	},
};