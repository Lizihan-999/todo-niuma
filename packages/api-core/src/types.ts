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

// Re-export shared types for consumer convenience
export type {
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
};

/* ---------------- ApiError ---------------- */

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

/* ---------------- SSE 帧结构 ---------------- */

export interface SSEFrame {
	event?: string;
	data: string;
}

/* ---------------- ChatStreamError ---------------- */

/**
 * SSE error 帧的结构化错误：
 * 完整保留后端 errorPayload 的 code（AI_KEY_REQUIRED / AI_KEY_INVALID 等），
 * 由消费端上抛，与流开启前的 HTTP ApiError 同一套路由。
 * status 固定 0：流已以 200 开启，帧内不带 HTTP 状态。
 */
export class ChatStreamError extends Error {
	readonly status = 0;
	readonly code?: string;

	constructor(message: string, code?: string) {
		super(message);
		this.name = 'ChatStreamError';
		this.code = code;
	}
}

/* ---------------- Task 查询 ---------------- */

export interface TaskQuery {
	tagId?: string;
	completed?: boolean;
	sortBy?: TaskSortKey;
	order?: SortOrder;
}

/* ---------------- AI 接口类型 ---------------- */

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

/* ---------------- 知识库 ---------------- */

/** 批量入库结果：items 实际落库条目，deduped 被去重跳过的条数 */
export interface KbBatchResult {
	items: KbItem[];
	deduped: number;
}

/* ---------------- Chat 会话 ---------------- */

/**
 * 会话契约：与后端 chat-repo.ts toSession() 逐字段对齐——
 * { id, title: string|null, summary: string|null, msgCount, lastActiveAt }。
 */
export interface ChatSession {
	id: string;
	title: string | null;
	summary: string | null;
	msgCount: number;
	lastActiveAt: string;
}

/**
 * 消息契约：与后端 chat-repo.ts toMessage() 对齐——
 * 后端返回 toolCalls（JSONB，可能为 null）、sessionId、tokensIn/tokensOut（可能为 null）。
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
	byModel?: Record<string, { prompt_tokens: number; completion_tokens: number }>;
	usageComplete?: boolean;
	prompt_tokens: number;
	completion_tokens: number;
	/** C10-1 加性：末轮实际使用的模型 id（后端 done 帧 / JSON 模式均携带） */
	model?: string;
}

export interface ChatSendInput {
	sessionId?: string;
	message: string;
	model?: string;
	clientTurnId?: string;
}

export interface ChatTurnView {
	clientTurnId: string;
	sessionId: string | null;
	status: 'running' | 'failed' | 'completed' | 'outcome_unknown';
	result: ChatJsonReply | null;
	errorCode: string | null;
}

export type PlanStatus =
	| 'generating'
	| 'awaiting_approval'
	| 'executing'
	| 'failed'
	| 'completed'
	| 'rejected';

export interface PlanItem {
	id: string;
	title: string;
	priority: 'low' | 'medium' | 'high';
	dueDate?: string;
	description?: string;
	phaseId?: string;
	phaseTitle?: string;
}

export interface ApprovedPlanItem extends PlanItem {
	taskId: string;
}

export interface PlanView {
	runId: string;
	kind: 'goal' | 'weekly_legacy';
	sessionId: string | null;
	goal: string;
	model: string;
	weekStart: string | null;
	targetDate: string | null;
	draftVersion: number;
	progress: Array<{
		itemId: string;
		taskId: string;
		phaseId: string | null;
		created: boolean;
		completed: boolean;
		missing: boolean;
	}>;
	status: PlanStatus;
	draft: PlanItem[] | null;
	approved: ApprovedPlanItem[] | null;
	createdTaskIds: string[];
	leaseExpiresAt: string | null;
	errorCode: string | null;
	errorMessage: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface PlanDecisionItem {
	id: string;
	selected: boolean;
	title: string;
	priority: 'low' | 'medium' | 'high';
	dueDate?: string | null;
	description?: string;
}

/** JSON 模式（AGENT_STREAM=off）完整响应 */
export interface ChatJsonReply {
	sessionId: string;
	reply: string;
	toolTrace: ChatToolTrace[];
	usage: ChatUsage;
}

/* ---------------- 主动关怀 ---------------- */

/** 关怀统计三项：逾期数 / 今日待办 / 近 7 日有更新的已完成任务数 */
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

/* ---------------- 会话累计用量 ---------------- */

/** 四期阶段7：会话累计 token 用量 */
export interface SessionUsage {
	byModel?: Record<string, { prompt_tokens: number; completion_tokens: number }>;
	usageComplete?: boolean;
	tokensIn: number;
	tokensOut: number;
	/** C10-1 加性：本轮实际模型 id */
	model?: string;
}

/**
 * GET /api/chat/sessions/:id 响应体。
 * 后端把会话字段展开在顶层（{ ...session, messages, usage }）。
 */
export interface ChatSessionDetail {
	session?: ChatSession;
	messages: ChatMessage[];
	usage?: SessionUsage;
	[key: string]: unknown;
}

/* ---------------- 用户画像记忆 ---------------- */

/** 记忆类型（逐字照抄 backend/src/memory-repo.ts） */
export interface UserMemory {
	id: string;
	kind: 'fact' | 'preference' | 'observation' | 'recap';
	content: string;
	confidence: number | null;
	createdAt: string;
}

/* ---------------- 上线合规、费用与执行助手 ---------------- */

export type FeedbackCategory = 'bug' | 'ai_quality' | 'feature' | 'privacy' | 'other';

export interface UserFeedbackItem {
	id: string;
	category: FeedbackCategory;
	content: string;
	createdAt: string;
}

export interface AiUsageSummary {
	todayDay: string;
	limits: {
		dailyChatLimit: number;
		dailyPlanLimit: number;
		userDailyBudgetFen: number;
		maxToolCallsPerTurn: number;
	};
	usedToday: {
		chatCalls: number;
		planCalls: number;
		sharedChatCalls: number;
		sharedPlanCalls: number;
		tokensIn: number;
		tokensOut: number;
		costFen: number;
	};
	remainingSharedQuota: {
		chatCalls: number;
		planCalls: number;
		userBudgetFen: number;
	};
	byFeature: Array<{ feature: string; calls: number; costFen: number }>;
}

export type BlockerReasonCode =
	| 'too_big'
	| 'blocked'
	| 'time_conflict'
	| 'low_energy'
	| 'unclear'
	| 'other';

export interface TaskExecutionLog {
	id: string;
	taskId: string;
	reasonCode: BlockerReasonCode;
	note?: string;
	day: string;
	createdAt: string;
}

export interface TodayFocusResult {
	today: string;
	items: Array<{
		taskId: string;
		title: string;
		priority: string;
		reason: string;
		nextStep: string;
	}>;
	summary: string;
	degraded: boolean;
	aiGenerated: boolean;
}

export interface PlanDiagnosis {
	runId: string;
	kind: 'goal' | 'weekly_legacy';
	status: PlanStatus;
	targetDate: string | null;
	daysRemaining: number | null;
	totalItems: number;
	completedItems: number;
	missingItems: number;
	overdueItems: number;
	completionRate: number;
	riskLevel: 'on_track' | 'at_risk' | 'delayed';
	phases: Array<{
		phaseId: string | null;
		title: string;
		total: number;
		done: number;
		overdue: number;
		missing: number;
	}>;
	blockers: TaskExecutionLog[];
}

export interface WeeklyReviewResult {
	periodStart: string;
	periodEnd: string;
	stats: {
		completedOnce: number;
		dailyCheckins: number;
		activePlans: number;
		blockersLogged: number;
	};
	highlights: string[];
	blockerInsights: string[];
	nextWeekFocus: string[];
	summary: string;
	degraded: boolean;
	aiGenerated: boolean;
}

export interface AgentSkillSummary {
	id: string;
	name: string;
	description: string;
	triggers: string[];
	recommendedTools: string[];
}
