import type {
	Task,
	Tag,
	TaskCreateInput,
	TaskUpdateInput,
	TagCreateInput,
	TagUpdateInput,
	AuthUser,
	RegisterInput,
	LoginInput,
	UserProfile,
	ProfilePatch,
	AiKeyInfo,
	KbItem,
	KbCreateInput,
} from './types.js';
import type {
	TaskQuery,
	AiModelCatalog,
	AiParseResult,
	AiRankResult,
	AiTranscribeResult,
	KbBatchResult,
	ChatSession,
	ChatSessionDetail,
	ChatSendInput,
	ChatJsonReply,
	ChatTurnView,
	PlanView,
	PlanDecisionItem,
	CarePayload,
	CareResponse,
	UserMemory,
	SSEFrame,
	FeedbackCategory,
	UserFeedbackItem,
	AiUsageSummary,
	BlockerReasonCode,
	TaskExecutionLog,
	TodayFocusResult,
	PlanDiagnosis,
	WeeklyReviewResult,
	AgentSkillSummary,
} from './types.js';
import type { StreamHandle } from './adapter.js';
import { getAdapter } from './adapter.js';
import { isUnauthorizedError } from './types.js';

/* ---------------- 辅助 ---------------- */

/** 默认超时 15s（对齐原 client.ts withTimeout）；chatApi SSE 长连接不走此超时 */
const DEFAULT_TIMEOUT = 15_000;

function buildQuery(params: Record<string, string | boolean | undefined>): string {
	const searchParams: string[] = [];
	for (const [key, value] of Object.entries(params)) {
		if (value !== undefined && value !== '') {
			searchParams.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
		}
	}
	return searchParams.length > 0 ? `?${searchParams.join('&')}` : '';
}

/* ---------------- taskApi ---------------- */

export const taskApi = {
	list(query: TaskQuery = {}): Promise<Task[]> {
		const qs = buildQuery({
			tagId: query.tagId,
			completed: query.completed,
			sortBy: query.sortBy,
			order: query.order,
		});
		return getAdapter().request<Task[]>(`/api/tasks${qs}`, { timeout: DEFAULT_TIMEOUT });
	},

	create(input: TaskCreateInput): Promise<Task> {
		return getAdapter().request<Task>('/api/tasks', {
			method: 'POST',
			body: input,
			timeout: DEFAULT_TIMEOUT,
		});
	},

	update(id: string, input: TaskUpdateInput): Promise<Task> {
		return getAdapter().request<Task>(`/api/tasks/${encodeURIComponent(id)}`, {
			method: 'PATCH',
			body: input,
			timeout: DEFAULT_TIMEOUT,
		});
	},

	remove(id: string): Promise<void> {
		return getAdapter().request<void>(`/api/tasks/${encodeURIComponent(id)}`, {
			method: 'DELETE',
			timeout: DEFAULT_TIMEOUT,
		});
	},

	/** AI 一期批量入库：任一非法整体 400（后端指明第几条），上限 20 条 */
	batch(tasks: TaskCreateInput[]): Promise<Task[]> {
		return getAdapter().request<Task[]>('/api/tasks/batch', {
			method: 'POST',
			body: { tasks },
			timeout: DEFAULT_TIMEOUT,
		});
	},

	/** P1：记录未完成任务阻塞/延期原因 */
	recordBlocker(
		taskId: string,
		input: { reasonCode: BlockerReasonCode; note?: string; saveMemory?: boolean },
	): Promise<TaskExecutionLog> {
		return getAdapter().request<TaskExecutionLog>(
			`/api/tasks/${encodeURIComponent(taskId)}/blocker`,
			{
				method: 'POST',
				body: input,
				timeout: DEFAULT_TIMEOUT,
			},
		);
	},

	listBlockers(taskId?: string): Promise<TaskExecutionLog[]> {
		const qs = buildQuery({ taskId });
		return getAdapter().request<TaskExecutionLog[]>(`/api/tasks/blockers${qs}`, {
			timeout: DEFAULT_TIMEOUT,
		});
	},
};

/* ---------------- tagApi ---------------- */

export const tagApi = {
	list(): Promise<Tag[]> {
		return getAdapter().request<Tag[]>('/api/tags', { timeout: DEFAULT_TIMEOUT });
	},

	create(input: TagCreateInput): Promise<Tag> {
		return getAdapter().request<Tag>('/api/tags', {
			method: 'POST',
			body: input,
			timeout: DEFAULT_TIMEOUT,
		});
	},

	update(id: string, input: TagUpdateInput): Promise<Tag> {
		return getAdapter().request<Tag>(`/api/tags/${encodeURIComponent(id)}`, {
			method: 'PATCH',
			body: input,
			timeout: DEFAULT_TIMEOUT,
		});
	},

	remove(id: string): Promise<void> {
		return getAdapter().request<void>(`/api/tags/${encodeURIComponent(id)}`, {
			method: 'DELETE',
			timeout: DEFAULT_TIMEOUT,
		});
	},
};

/* ---------------- authApi ---------------- */

/** 鉴权接口：凭证全部走 httpOnly cookie，前端不落任何 token */
export const authApi = {
	/** 注册即登录：后端 201 返回 { user } 并已 Set-Cookie */
	async register(input: RegisterInput): Promise<AuthUser> {
		const data = await getAdapter().request<{ user: AuthUser }>('/api/auth/register', {
			method: 'POST',
			body: input,
			timeout: DEFAULT_TIMEOUT,
		});
		return data.user;
	},

	async login(input: LoginInput): Promise<AuthUser> {
		const data = await getAdapter().request<{ user: AuthUser }>('/api/auth/login', {
			method: 'POST',
			body: input,
			timeout: DEFAULT_TIMEOUT,
		});
		return data.user;
	},

	logout(): Promise<void> {
		return getAdapter().request<void>('/api/auth/logout', {
			method: 'POST',
			timeout: DEFAULT_TIMEOUT,
		});
	},

	unbindWechat(): Promise<{ ok: boolean; unbound?: boolean }> {
		return getAdapter().request<{ ok: boolean; unbound?: boolean }>('/api/auth/wx-bind', {
			method: 'DELETE',
			timeout: DEFAULT_TIMEOUT,
		});
	},

	/** 探测当前登录态：401 → 未登录（返回 null），其余错误照常抛出 */
	async me(): Promise<AuthUser | null> {
		try {
			const data = await getAdapter().request<{ user: AuthUser }>('/api/auth/me', {
				timeout: DEFAULT_TIMEOUT,
			});
			return data.user;
		} catch (err) {
			if (isUnauthorizedError(err)) return null;
			throw err;
		}
	},
};

/* ---------------- aiApi ---------------- */

export const aiApi = {
	models(): Promise<AiModelCatalog> {
		return getAdapter().request<AiModelCatalog>('/api/ai/models', { timeout: DEFAULT_TIMEOUT });
	},

	parseText(input: { text: string; model?: string }): Promise<AiParseResult> {
		return getAdapter().request<AiParseResult>('/api/ai/parse-text', {
			method: 'POST',
			body: input,
			timeout: DEFAULT_TIMEOUT,
		});
	},

	parseImage(input: { image: string; model?: string }): Promise<AiParseResult> {
		return getAdapter().request<AiParseResult>('/api/ai/parse-image', {
			method: 'POST',
			body: input,
			timeout: DEFAULT_TIMEOUT,
		});
	},

	/** 排班：服务端直接读当前用户未完成任务 */
	rank(input: { model?: string } = {}): Promise<AiRankResult> {
		return getAdapter().request<AiRankResult>('/api/ai/rank', {
			method: 'POST',
			body: input,
			timeout: DEFAULT_TIMEOUT,
		});
	},

	/**
	 * 四期阶段7 语音转写：audio = 16kHz/mono/16bit WAV 的 base64（≤60 秒）。
	 * 400 音频非法/超长/模型越界；402 AI_KEY_REQUIRED；503 上游异常；504 上游超时。
	 */
	transcribe(input: { audio: string; model?: string }): Promise<AiTranscribeResult> {
		return getAdapter().request<AiTranscribeResult>('/api/ai/transcribe', {
			method: 'POST',
			body: input,
			timeout: DEFAULT_TIMEOUT,
		});
	},

	todayFocus(input: { model?: string } = {}): Promise<TodayFocusResult> {
		return getAdapter().request<TodayFocusResult>('/api/ai/today-focus', {
			method: 'POST',
			body: input,
			timeout: 30_000,
		});
	},

	weeklyReview(
		input: { model?: string; saveMemory?: boolean } = {},
	): Promise<WeeklyReviewResult> {
		return getAdapter().request<WeeklyReviewResult>('/api/ai/weekly-review', {
			method: 'POST',
			body: input,
			timeout: 30_000,
		});
	},

	skills(): Promise<AgentSkillSummary[]> {
		return getAdapter().request<AgentSkillSummary[]>('/api/ai/skills', {
			timeout: DEFAULT_TIMEOUT,
		});
	},
};

/* ---------------- profileApi ---------------- */

export const profileApi = {
	/** 个人信息 + 钥匙掩码；401 由调用方按登录失效处理 */
	get(): Promise<UserProfile> {
		return getAdapter().request<UserProfile>('/api/profile', { timeout: DEFAULT_TIMEOUT });
	},

	/** PATCH 语义：键存在才更新，显式 null 清除；后端回全量档案 */
	update(patch: ProfilePatch): Promise<UserProfile> {
		return getAdapter().request<UserProfile>('/api/profile', {
			method: 'PATCH',
			body: patch,
			timeout: DEFAULT_TIMEOUT,
		});
	},

	/** 配置/更换钥匙：后端实测后才 201，仅回掩码 */
	setApiKey(key: string): Promise<AiKeyInfo> {
		return getAdapter().request<AiKeyInfo>('/api/profile/api-key', {
			method: 'PUT',
			body: { key },
			timeout: DEFAULT_TIMEOUT,
		});
	},

	deleteApiKey(): Promise<void> {
		return getAdapter().request<void>('/api/profile/api-key', {
			method: 'DELETE',
			timeout: DEFAULT_TIMEOUT,
		});
	},

	aiUsage(): Promise<AiUsageSummary> {
		return getAdapter().request<AiUsageSummary>('/api/profile/ai-usage', {
			timeout: DEFAULT_TIMEOUT,
		});
	},

	exportData(): Promise<Record<string, unknown>> {
		return getAdapter().request<Record<string, unknown>>('/api/profile/export', {
			timeout: 30_000,
		});
	},

	listFeedback(): Promise<{ items: UserFeedbackItem[] }> {
		return getAdapter().request<{ items: UserFeedbackItem[] }>('/api/profile/feedback', {
			timeout: DEFAULT_TIMEOUT,
		});
	},

	submitFeedback(input: {
		category: FeedbackCategory;
		content: string;
	}): Promise<UserFeedbackItem> {
		return getAdapter().request<UserFeedbackItem>('/api/profile/feedback', {
			method: 'POST',
			body: input,
			timeout: DEFAULT_TIMEOUT,
		});
	},

	deleteAccount(): Promise<{ deleted: boolean }> {
		return getAdapter().request<{ deleted: boolean }>('/api/profile/account', {
			method: 'DELETE',
			body: { confirm: 'DELETE' },
			timeout: DEFAULT_TIMEOUT,
		});
	},
};

/* ---------------- kbApi ---------------- */

export const kbApi = {
	/** 列表；带 q 走语义检索（后端检索失败降级关键词） */
	async list(q?: string): Promise<KbItem[]> {
		const qs = q ? `?q=${encodeURIComponent(q)}` : '';
		const data = await getAdapter().request<{ items: KbItem[] }>(`/api/kb/items${qs}`, {
			timeout: DEFAULT_TIMEOUT,
		});
		return data.items;
	},

	/** 单条创建：409 内容重复；402 无钥匙（AI_KEY_REQUIRED）；400 校验或配额 */
	create(input: KbCreateInput): Promise<KbItem> {
		return getAdapter().request<KbItem>('/api/kb/items', {
			method: 'POST',
			body: input,
			timeout: DEFAULT_TIMEOUT,
		});
	},

	/** 批量创建（≤20 条）：重复条目不入库由 deduped 告知；400 指明第几条 */
	createBatch(items: KbCreateInput[]): Promise<KbBatchResult> {
		return getAdapter().request<KbBatchResult>('/api/kb/items/batch', {
			method: 'POST',
			body: { items },
			timeout: DEFAULT_TIMEOUT,
		});
	},

	remove(id: string): Promise<void> {
		return getAdapter().request<void>(`/api/kb/items/${encodeURIComponent(id)}`, {
			method: 'DELETE',
			timeout: DEFAULT_TIMEOUT,
		});
	},
};

/* ---------------- chatApi ---------------- */

export const chatApi = {
	getTurn(clientTurnId: string): Promise<ChatTurnView> {
		return getAdapter().request<ChatTurnView>(
			`/api/chat/turns/${encodeURIComponent(clientTurnId)}`,
			{ timeout: DEFAULT_TIMEOUT },
		);
	},
	startPlan(input: {
		runId: string;
		goal: string;
		kind: 'goal' | 'weekly_legacy';
		targetDate?: string;
		sessionId?: string;
		model?: string;
	}): Promise<PlanView> {
		return getAdapter().request<PlanView>('/api/chat/plans', {
			method: 'POST',
			body: input,
			timeout: 120_000,
		});
	},
	listPlans(sessionId?: string): Promise<PlanView[]> {
		return getAdapter().request<PlanView[]>(
			`/api/chat/plans${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`,
			{ timeout: DEFAULT_TIMEOUT },
		);
	},
	getPlan(runId: string): Promise<PlanView> {
		return getAdapter().request<PlanView>(`/api/chat/plans/${encodeURIComponent(runId)}`, {
			timeout: DEFAULT_TIMEOUT,
		});
	},
	decidePlan(
		runId: string,
		decision: 'approve' | 'reject',
		items?: PlanDecisionItem[],
	): Promise<PlanView> {
		return getAdapter().request<PlanView>(
			`/api/chat/plans/${encodeURIComponent(runId)}/decision`,
			{
				method: 'POST',
				body: { decision, items },
				timeout: 120_000,
			},
		);
	},
	resumePlan(runId: string): Promise<PlanView> {
		return getAdapter().request<PlanView>(
			`/api/chat/plans/${encodeURIComponent(runId)}/resume`,
			{
				method: 'POST',
				timeout: 120_000,
			},
		);
	},
	diagnosePlan(runId: string): Promise<PlanDiagnosis> {
		return getAdapter().request<PlanDiagnosis>(
			`/api/chat/plans/${encodeURIComponent(runId)}/diagnosis`,
			{
				timeout: DEFAULT_TIMEOUT,
			},
		);
	},
	replan(
		runId: string,
		input: { newRunId: string; reason?: string; targetDate?: string },
	): Promise<PlanView> {
		return getAdapter().request<PlanView>(
			`/api/chat/plans/${encodeURIComponent(runId)}/replan`,
			{
				method: 'POST',
				body: input,
				timeout: 120_000,
			},
		);
	},
	/**
	 * 会话列表（最近活跃倒序）。
	 * 后端 GET /api/chat/sessions 返回裸数组，{ sessions } 包裹形态仅作防御性兼容。
	 * 修复轮 C9：只做 snake_case 防御性归一（last_active_at → lastActiveAt）。
	 */
	async listSessions(): Promise<ChatSession[]> {
		const data = await getAdapter().request<ChatSession[] | { sessions?: ChatSession[] }>(
			'/api/chat/sessions',
			{ timeout: DEFAULT_TIMEOUT },
		);
		const list = Array.isArray(data) ? data : (data.sessions ?? []);
		return list.map((s) => {
			const snake = s as ChatSession & { last_active_at?: string };
			return { ...s, lastActiveAt: snake.last_active_at ?? snake.lastActiveAt };
		});
	},

	/**
	 * 单会话详情 + 最近 40 条消息（时间正序）。
	 * 四期阶段7 加性变更：顶层多一个 usage（会话累计 token）。
	 */
	async getSession(id: string): Promise<ChatSessionDetail> {
		return getAdapter().request<ChatSessionDetail>(
			`/api/chat/sessions/${encodeURIComponent(id)}`,
			{ timeout: DEFAULT_TIMEOUT },
		);
	},

	/** 删除会话 */
	deleteSession(id: string): Promise<void> {
		return getAdapter().request<void>(`/api/chat/sessions/${encodeURIComponent(id)}`, {
			method: 'DELETE',
			timeout: DEFAULT_TIMEOUT,
		});
	},

	/**
	 * SSE 流式发送（替代原 sendSSE）：
	 * 通过 adapter.stream 发起流式请求，逐帧回调 onFrame。
	 * 消费端拿到 SSEFrame 后调用 processFrame 获取语义事件。
	 */
	sendStream(
		input: ChatSendInput,
		onFrame: (frame: SSEFrame) => void,
		onError?: (err: Error) => void,
	): StreamHandle {
		return getAdapter().stream('/api/chat/send', input, onFrame, onError);
	},

	/**
	 * JSON 模式发送（AGENT_STREAM=off）：
	 * 当服务端未开启 SSE 时，用普通请求获取完整 JSON 响应。
	 */
	send(input: ChatSendInput): Promise<ChatJsonReply> {
		return getAdapter().request<ChatJsonReply>('/api/chat/send', {
			method: 'POST',
			body: input,
			timeout: 120_000,
		});
	},

	/** 主动关怀（懒触发）：任何网络/非200异常一律吞成 null，绝不向上抛 */
	async getCare(): Promise<CarePayload | null> {
		try {
			const data = await getAdapter().request<CareResponse>('/api/chat/care', {
				timeout: DEFAULT_TIMEOUT,
			});
			return data.care ?? null;
		} catch {
			return null;
		}
	},

	/** C10-2：记忆列表（GET /api/chat/memories，limit 50） */
	listMemories(): Promise<UserMemory[]> {
		return getAdapter().request<UserMemory[]>('/api/chat/memories', {
			timeout: DEFAULT_TIMEOUT,
		});
	},

	/** C10-2：删一条记忆（DELETE /api/chat/memories/:id，204 无 body） */
	deleteMemory(id: string): Promise<void> {
		return getAdapter().request<void>(`/api/chat/memories/${encodeURIComponent(id)}`, {
			method: 'DELETE',
			timeout: DEFAULT_TIMEOUT,
		});
	},
};
