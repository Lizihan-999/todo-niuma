/* ---------------- types ---------------- */
export {
	ApiError,
	ChatStreamError,
	isUnauthorizedError,
} from './types.js';
export { newClientTurnId } from './turn-id.js';

export type {
	// Shared re-exports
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
	// api-core owned types
	SSEFrame,
	TaskQuery,
	AiModelCatalog,
	AiParseResult,
	AiRankEntry,
	AiRankResult,
	AiTranscribeResult,
	KbBatchResult,
	ChatSession,
	ChatMessage,
	ChatToolTrace,
	ChatUsage,
	ChatSendInput,
	ChatTurnView,
	PlanStatus,
	PlanItem,
	ApprovedPlanItem,
	PlanView,
	PlanDecisionItem,
	ChatJsonReply,
	CareStats,
	CarePayload,
	CareResponse,
	SessionUsage,
	ChatSessionDetail,
	UserMemory,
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

/* ---------------- adapter ---------------- */
export {
	configureApiClient,
	getAdapter,
	getBaseUrl,
} from './adapter.js';

export type {
	HttpAdapter,
	RequestOptions,
	UploadResult,
	StreamHandle,
} from './adapter.js';

/* ---------------- sse-parser ---------------- */
export {
	EMPTY_REPLY_FALLBACK,
	parseSSEChunk,
	processFrame,
} from './sse-parser.js';

export type { FrameEvent } from './sse-parser.js';

/* ---------------- endpoints ---------------- */
export {
	taskApi,
	tagApi,
	authApi,
	aiApi,
	profileApi,
	kbApi,
	chatApi,
} from './endpoints.js';
export { accumulateUsage } from './usage.js';
