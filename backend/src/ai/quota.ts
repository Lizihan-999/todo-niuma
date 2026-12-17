import { randomUUID } from "node:crypto";
import { todayBeijing } from "../beijing.js";
import { getDatabaseUrl, LOCAL_USER_ID, withRetry } from "../db.js";
import { estimateTokens } from "./context-budget.js";

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function normalizePgUserId(userId: string): string | null {
	if (userId === "local") return LOCAL_USER_ID;
	return UUID_RE.test(userId) ? userId : null;
}

import { sendOpsAlert } from "../observability.js";
import type { TodoRepo } from "../repo.js";
import type { AiError } from "./client.js";
import { resolveUserKeyWithSource } from "./user-key.js";

export type AiFeatureCategory =
	| "chat"
	| "plan"
	| "parse_text"
	| "parse_image"
	| "rank"
	| "today_focus"
	| "weekly_review"
	| "asr"
	| "embed"
	| "rerank"
	| "care"
	| "replan";

export interface AiUsageRecordInput {
	userId: string;
	feature: AiFeatureCategory;
	model: string;
	usedSharedKey: boolean;
	tokensIn?: number;
	tokensOut?: number;
	durationSeconds?: number;
	latencyMs?: number;
	status: "ok" | "failed" | "degraded";
	errorCode?: string;
	requestId?: string;
}

export interface UserAiUsageSummary {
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
	byFeature: Array<{
		feature: string;
		calls: number;
		costFen: number;
	}>;
}

/** 微元计价（1 元 = 1,000,000 micros；1 分 = 10,000 micros） */
const TOKEN_PRICE_PER_1K_YUAN: Record<string, { in: number; out: number }> = {
	"qwen-flash": { in: 0.00015, out: 0.0015 },
	"qwen-turbo": { in: 0.0003, out: 0.0006 },
	"qwen-plus": { in: 0.0008, out: 0.002 },
	"qwen-max": { in: 0.0024, out: 0.0096 },
	"qwen-long": { in: 0.0005, out: 0.002 },
	"qwen-vl-plus": { in: 0.0008, out: 0.002 },
	"qwen-vl-max": { in: 0.0016, out: 0.004 },
	"text-embedding-v4": { in: 0.0005, out: 0 },
	"gte-rerank-v2": { in: 0.0005, out: 0 },
};

const FALLBACK_TOKEN_PRICE = { in: 0.0024, out: 0.0096 };
const DEFAULT_DAILY_CHAT_LIMIT = 20;
const DEFAULT_DAILY_PLAN_LIMIT = 5;
const DEFAULT_MAX_TOOL_CALLS_PER_TURN = 6;
const DEFAULT_USER_DAILY_BUDGET_FEN = 200;
const DEFAULT_PLATFORM_DAILY_BUDGET_FEN = 5000;
const DEFAULT_PLATFORM_MONTHLY_BUDGET_FEN = 30000;

interface MemoryLedgerRow {
	id: string;
	userId: string;
	feature: AiFeatureCategory;
	model: string;
	usedSharedKey: boolean;
	tokensIn: number;
	tokensOut: number;
	costMicros: number;
	latencyMs: number;
	status: "ok" | "failed" | "degraded";
	errorCode: string | null;
	day: string;
	month: string;
}

const memoryLedger: MemoryLedgerRow[] = [];
const inFlightReservations = new Map<
	string,
	{
		userId: string;
		feature: AiFeatureCategory;
		estimatedCostMicros: number;
		createdAt: number;
	}
>();
let quotaQueue: Promise<void> = Promise.resolve();

function estimateReservationCostMicros(
	feature: AiFeatureCategory,
	estimatedTokensIn?: number,
): number {
	if (feature === "embed") {
		return estimateCostMicros(
			"text-embedding-v4",
			estimatedTokensIn ?? 1500,
			0,
		);
	}
	if (feature === "rerank") {
		return estimateCostMicros("gte-rerank-v2", estimatedTokensIn ?? 1500, 0);
	}
	if (isPlanFeature(feature)) {
		return estimateCostMicros("qwen-plus", estimatedTokensIn ?? 2000, 1000);
	}
	if (feature === "parse_image") {
		return estimateCostMicros(
			"qwen-vl-plus",
			(estimatedTokensIn ?? 500) + 1024,
			400,
		);
	}
	return estimateCostMicros("qwen-plus", estimatedTokensIn ?? 1200, 400);
}

async function withQuotaLock<T>(fn: () => Promise<T>): Promise<T> {
	let release!: () => void;
	const next = new Promise<void>((resolve) => {
		release = resolve;
	});
	const prev = quotaQueue;
	quotaQueue = prev.then(
		() => next,
		() => next,
	);
	await prev;
	try {
		return await fn();
	} finally {
		release();
	}
}

export function estimateAiCostFromTexts(
	promptText: string,
	outputText: string,
): { tokensIn: number; tokensOut: number } {
	return {
		tokensIn: estimateTokens(promptText),
		tokensOut: estimateTokens(outputText),
	};
}

function parseEnvInt(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return fallback;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 0 ? n : fallback;
}

export function getQuotaLimits() {
	return {
		dailyChatLimit: parseEnvInt(
			"AI_DAILY_CHAT_LIMIT",
			DEFAULT_DAILY_CHAT_LIMIT,
		),
		dailyPlanLimit: parseEnvInt(
			"AI_DAILY_PLAN_LIMIT",
			DEFAULT_DAILY_PLAN_LIMIT,
		),
		maxToolCallsPerTurn: Math.max(
			1,
			parseEnvInt(
				"AI_MAX_TOOL_CALLS_PER_TURN",
				DEFAULT_MAX_TOOL_CALLS_PER_TURN,
			),
		),
		userDailyBudgetFen: parseEnvInt(
			"AI_USER_DAILY_BUDGET_FEN",
			DEFAULT_USER_DAILY_BUDGET_FEN,
		),
		platformDailyBudgetFen: parseEnvInt(
			"AI_PLATFORM_DAILY_BUDGET_FEN",
			DEFAULT_PLATFORM_DAILY_BUDGET_FEN,
		),
		platformMonthlyBudgetFen: parseEnvInt(
			"AI_PLATFORM_MONTHLY_BUDGET_FEN",
			DEFAULT_PLATFORM_MONTHLY_BUDGET_FEN,
		),
	};
}

function normalizeModel(model: string): string {
	return model
		.trim()
		.toLowerCase()
		.replace(/-\d{4}-\d{2}-\d{2}$/, "")
		.replace(/-latest$/, "");
}

export function estimateCostMicros(
	model: string,
	tokensIn = 0,
	tokensOut = 0,
	durationSeconds?: number,
): number {
	const norm = normalizeModel(model);
	if (
		norm.includes("asr") &&
		durationSeconds !== undefined &&
		durationSeconds > 0
	) {
		return Math.ceil(durationSeconds * 0.00022 * 1_000_000);
	}
	const price = TOKEN_PRICE_PER_1K_YUAN[norm] ?? FALLBACK_TOKEN_PRICE;
	const yuan =
		(Math.max(0, tokensIn) * price.in + Math.max(0, tokensOut) * price.out) /
		1000;
	return Math.ceil(yuan * 1_000_000);
}

function isPlanFeature(feature: AiFeatureCategory): boolean {
	return feature === "plan" || feature === "replan";
}

function isChatQuotaFeature(feature: AiFeatureCategory): boolean {
	return (
		feature === "chat" ||
		feature === "parse_text" ||
		feature === "parse_image" ||
		feature === "rank" ||
		feature === "today_focus" ||
		feature === "weekly_review" ||
		feature === "asr"
	);
}

function quotaExceededError(code: string, message: string): AiError {
	const err: AiError = new Error(message);
	err.status = 429;
	err.code = code;
	return err;
}

function usePostgresLedger(): boolean {
	return Boolean(getDatabaseUrl());
}

async function readSharedUsageSnapshot(userId: string): Promise<{
	userDailyChatCalls: number;
	userDailyPlanCalls: number;
	userDailyCostMicros: number;
	platformDailyCostMicros: number;
	platformMonthlyCostMicros: number;
}> {
	const today = todayBeijing();
	const month = today.slice(0, 7);

	const pgUid = normalizePgUserId(userId);
	if (usePostgresLedger() && pgUid) {
		try {
			const dayStart = `${today}T00:00:00+08:00`;
			const monthStart = `${month}-01T00:00:00+08:00`;
			const rows = (await withRetry(
				(sql) => sql`
				SELECT
					count(*) FILTER (
						WHERE user_id = ${pgUid}::uuid
						  AND used_shared_key = true
						  AND created_at >= ${dayStart}::timestamptz
						  AND feature IN ('chat','parse_text','parse_image','rank','today_focus','weekly_review','asr')
					)::int AS user_chat_calls,
					count(*) FILTER (
						WHERE user_id = ${pgUid}::uuid
						  AND used_shared_key = true
						  AND created_at >= ${dayStart}::timestamptz
						  AND feature IN ('plan','replan')
					)::int AS user_plan_calls,
					coalesce(sum(cost_micros) FILTER (
						WHERE user_id = ${pgUid}::uuid
						  AND used_shared_key = true
						  AND created_at >= ${dayStart}::timestamptz
					), 0)::bigint AS user_daily_cost,
					coalesce(sum(cost_micros) FILTER (
						WHERE used_shared_key = true
						  AND created_at >= ${dayStart}::timestamptz
					), 0)::bigint AS platform_daily_cost,
					coalesce(sum(cost_micros) FILTER (
						WHERE used_shared_key = true
						  AND created_at >= ${monthStart}::timestamptz
					), 0)::bigint AS platform_monthly_cost
				FROM ai_usage_ledger`,
			)) as Array<Record<string, unknown>>;
			const r = rows[0] ?? {};
			return {
				userDailyChatCalls: Number(r.user_chat_calls ?? 0),
				userDailyPlanCalls: Number(r.user_plan_calls ?? 0),
				userDailyCostMicros: Number(r.user_daily_cost ?? 0),
				platformDailyCostMicros: Number(r.platform_daily_cost ?? 0),
				platformMonthlyCostMicros: Number(r.platform_monthly_cost ?? 0),
			};
		} catch {
			// Fall back to in-memory ledger if table is absent in an unmigrated test DB.
		}
	}

	let userDailyChatCalls = 0;
	let userDailyPlanCalls = 0;
	let userDailyCostMicros = 0;
	let platformDailyCostMicros = 0;
	let platformMonthlyCostMicros = 0;
	for (const row of memoryLedger) {
		if (!row.usedSharedKey) continue;
		if (row.month === month) platformMonthlyCostMicros += row.costMicros;
		if (row.day === today) {
			platformDailyCostMicros += row.costMicros;
			if (row.userId === userId) {
				userDailyCostMicros += row.costMicros;
				if (isPlanFeature(row.feature)) userDailyPlanCalls += 1;
				else if (isChatQuotaFeature(row.feature)) userDailyChatCalls += 1;
			}
		}
	}
	return {
		userDailyChatCalls,
		userDailyPlanCalls,
		userDailyCostMicros,
		platformDailyCostMicros,
		platformMonthlyCostMicros,
	};
}

/**
 * 解析用户密钥并执行共享 Key 配额/预算门禁。
 * 用户自带百炼 Key（byok）不受平台共享额度拦截；使用平台共享 Key 时严格执行每日次数与预算上限。
 */
export async function authorizeAiCall(
	repo: TodoRepo,
	userId: string,
	feature: AiFeatureCategory,
	opts?: { estimatedTokensIn?: number },
): Promise<{ apiKey: string; usedSharedKey: boolean; reservationId?: string }> {
	const resolved = await resolveUserKeyWithSource(repo, userId);
	const usedSharedKey = resolved.source === "shared";
	if (!usedSharedKey) {
		return { apiKey: resolved.apiKey, usedSharedKey: false };
	}

	return withQuotaLock(async () => {
		const limits = getQuotaLimits();
		const usage = await readSharedUsageSnapshot(userId);
		const cutoff = Date.now() - 5 * 60 * 1000;
		let pendingChat = 0;
		let pendingPlan = 0;
		let pendingAuxCalls = 0;
		let pendingUserCostMicros = 0;
		let pendingPlatformCostMicros = 0;
		for (const [rid, entry] of inFlightReservations.entries()) {
			if (entry.createdAt < cutoff) {
				inFlightReservations.delete(rid);
				continue;
			}
			pendingPlatformCostMicros += entry.estimatedCostMicros;
			if (entry.userId !== userId) continue;
			pendingUserCostMicros += entry.estimatedCostMicros;
			if (isPlanFeature(entry.feature)) pendingPlan += 1;
			else if (isChatQuotaFeature(entry.feature)) pendingChat += 1;
			else pendingAuxCalls += 1;
		}

		if (
			isPlanFeature(feature) &&
			usage.userDailyPlanCalls + pendingPlan >= limits.dailyPlanLimit
		) {
			throw quotaExceededError(
				"AI_DAILY_QUOTA_EXCEEDED",
				`今日免费目标规划额度已用完（${limits.dailyPlanLimit} 次/天），普通待办不受影响；可在设置中心配置自带百炼 Key 继续使用`,
			);
		}
		if (
			isChatQuotaFeature(feature) &&
			usage.userDailyChatCalls + pendingChat >= limits.dailyChatLimit
		) {
			throw quotaExceededError(
				"AI_DAILY_QUOTA_EXCEEDED",
				`今日免费 AI 对话额度已用完（${limits.dailyChatLimit} 次/天），普通待办不受影响；可在设置中心配置自带百炼 Key 继续使用`,
			);
		}
		if (
			!isPlanFeature(feature) &&
			!isChatQuotaFeature(feature) &&
			pendingAuxCalls >= Math.max(4, limits.dailyChatLimit)
		) {
			throw quotaExceededError(
				"AI_DAILY_QUOTA_EXCEEDED",
				"当前并发向量化/辅助 AI 请求过多，请稍后重试或配置自带百炼 Key",
			);
		}
		const effectiveUserCostMicros =
			usage.userDailyCostMicros + pendingUserCostMicros;
		if (effectiveUserCostMicros >= limits.userDailyBudgetFen * 10_000) {
			throw quotaExceededError(
				"AI_BUDGET_EXHAUSTED",
				"今日个人免费 AI 预算已用完，普通待办功能正常可用；可配置自带百炼 Key 继续使用",
			);
		}

		const platformDailyLimitMicros = limits.platformDailyBudgetFen * 10_000;
		const platformMonthlyLimitMicros = limits.platformMonthlyBudgetFen * 10_000;
		const effectivePlatformDailyMicros =
			usage.platformDailyCostMicros + pendingPlatformCostMicros;
		const effectivePlatformMonthlyMicros =
			usage.platformMonthlyCostMicros + pendingPlatformCostMicros;
		if (
			platformDailyLimitMicros > 0 &&
			effectivePlatformDailyMicros >= platformDailyLimitMicros
		) {
			sendOpsAlert("PLATFORM_DAILY_BUDGET_EXHAUSTED", {
				costFen: Math.round(effectivePlatformDailyMicros / 10_000),
				limitFen: limits.platformDailyBudgetFen,
			});
			throw quotaExceededError(
				"AI_BUDGET_EXHAUSTED",
				"平台今日共享 AI 预算已达上限，普通待办功能正常可用；可配置自带百炼 Key 继续使用",
			);
		}
		if (
			platformMonthlyLimitMicros > 0 &&
			effectivePlatformMonthlyMicros >= platformMonthlyLimitMicros
		) {
			sendOpsAlert("PLATFORM_MONTHLY_BUDGET_EXHAUSTED", {
				costFen: Math.round(effectivePlatformMonthlyMicros / 10_000),
				limitFen: limits.platformMonthlyBudgetFen,
			});
			throw quotaExceededError(
				"AI_BUDGET_EXHAUSTED",
				"平台本月共享 AI 预算已达上限，普通待办功能正常可用；可配置自带百炼 Key 继续使用",
			);
		}
		if (
			platformMonthlyLimitMicros > 0 &&
			effectivePlatformMonthlyMicros >= platformMonthlyLimitMicros * 0.8
		) {
			sendOpsAlert("PLATFORM_MONTHLY_BUDGET_WARN_80", {
				costFen: Math.round(effectivePlatformMonthlyMicros / 10_000),
				limitFen: limits.platformMonthlyBudgetFen,
			});
		}

		const reservationId = randomUUID();
		inFlightReservations.set(reservationId, {
			userId,
			feature,
			estimatedCostMicros: estimateReservationCostMicros(
				feature,
				opts?.estimatedTokensIn,
			),
			createdAt: Date.now(),
		});
		return { apiKey: resolved.apiKey, usedSharedKey: true, reservationId };
	});
}

export async function recordAiUsage(
	input: AiUsageRecordInput & { reservationId?: string },
): Promise<void> {
	if (input.reservationId) {
		inFlightReservations.delete(input.reservationId);
	} else {
		for (const [rid, entry] of inFlightReservations.entries()) {
			if (entry.userId === input.userId && entry.feature === input.feature) {
				inFlightReservations.delete(rid);
				break;
			}
		}
	}
	const tokensIn = Math.max(0, Math.round(input.tokensIn ?? 0));
	const tokensOut = Math.max(0, Math.round(input.tokensOut ?? 0));
	const costMicros = estimateCostMicros(
		input.model,
		tokensIn,
		tokensOut,
		input.durationSeconds,
	);
	const latencyMs = Math.max(0, Math.round(input.latencyMs ?? 0));
	const today = todayBeijing();
	const id = randomUUID();

	memoryLedger.push({
		id,
		userId: input.userId,
		feature: input.feature,
		model: input.model,
		usedSharedKey: input.usedSharedKey,
		tokensIn,
		tokensOut,
		costMicros,
		latencyMs,
		status: input.status,
		errorCode: input.errorCode ?? null,
		day: today,
		month: today.slice(0, 7),
	});
	if (memoryLedger.length > 5000) memoryLedger.shift();

	const pgUid = normalizePgUserId(input.userId);
	if (!usePostgresLedger() || !pgUid) return;
	try {
		await withRetry(
			(sql) => sql`
			INSERT INTO ai_usage_ledger (
				id, user_id, feature, model, used_shared_key,
				tokens_in, tokens_out, cost_micros, latency_ms, status, error_code, request_id
			) VALUES (
				${id}::uuid, ${pgUid}::uuid, ${input.feature}, ${input.model}, ${input.usedSharedKey},
				${tokensIn}, ${tokensOut}, ${costMicros}, ${latencyMs}, ${input.status},
				${input.errorCode ?? null}, ${input.requestId ?? null}
			)`,
		);
	} catch (err) {
		console.error(
			"[ai-quota] failed to persist usage ledger:",
			err instanceof Error ? err.message : String(err),
		);
	}
}

export async function getUserAiUsageSummary(
	userId: string,
): Promise<UserAiUsageSummary> {
	const today = todayBeijing();
	const limits = getQuotaLimits();

	let chatCalls = 0;
	let planCalls = 0;
	let sharedChatCalls = 0;
	let sharedPlanCalls = 0;
	let tokensIn = 0;
	let tokensOut = 0;
	let costMicros = 0;
	let sharedCostMicros = 0;
	const byFeatureMap = new Map<string, { calls: number; costMicros: number }>();

	const pgUid = normalizePgUserId(userId);
	if (usePostgresLedger() && pgUid) {
		try {
			const dayStart = `${today}T00:00:00+08:00`;
			const rows = (await withRetry(
				(sql) => sql`
				SELECT feature, used_shared_key, tokens_in, tokens_out, cost_micros
				FROM ai_usage_ledger
				WHERE user_id = ${pgUid}::uuid AND created_at >= ${dayStart}::timestamptz`,
			)) as Array<Record<string, unknown>>;
			for (const r of rows) {
				const feature = r.feature as AiFeatureCategory;
				const shared = r.used_shared_key === true;
				const cost = Number(r.cost_micros ?? 0);
				tokensIn += Number(r.tokens_in ?? 0);
				tokensOut += Number(r.tokens_out ?? 0);
				costMicros += cost;
				if (shared) sharedCostMicros += cost;
				if (isPlanFeature(feature)) {
					planCalls += 1;
					if (shared) sharedPlanCalls += 1;
				} else if (isChatQuotaFeature(feature)) {
					chatCalls += 1;
					if (shared) sharedChatCalls += 1;
				}
				const agg = byFeatureMap.get(feature) ?? { calls: 0, costMicros: 0 };
				agg.calls += 1;
				agg.costMicros += cost;
				byFeatureMap.set(feature, agg);
			}
			return {
				todayDay: today,
				limits: {
					dailyChatLimit: limits.dailyChatLimit,
					dailyPlanLimit: limits.dailyPlanLimit,
					userDailyBudgetFen: limits.userDailyBudgetFen,
					maxToolCallsPerTurn: limits.maxToolCallsPerTurn,
				},
				usedToday: {
					chatCalls,
					planCalls,
					sharedChatCalls,
					sharedPlanCalls,
					tokensIn,
					tokensOut,
					costFen: Math.round(costMicros / 10_000),
				},
				remainingSharedQuota: {
					chatCalls: Math.max(0, limits.dailyChatLimit - sharedChatCalls),
					planCalls: Math.max(0, limits.dailyPlanLimit - sharedPlanCalls),
					userBudgetFen: Math.max(
						0,
						limits.userDailyBudgetFen - Math.round(sharedCostMicros / 10_000),
					),
				},
				byFeature: [...byFeatureMap.entries()].map(([feature, val]) => ({
					feature,
					calls: val.calls,
					costFen: Math.round(val.costMicros / 10_000),
				})),
			};
		} catch {
			// Fall back to memory ledger.
		}
	}

	for (const row of memoryLedger) {
		if (row.userId !== userId || row.day !== today) continue;
		tokensIn += row.tokensIn;
		tokensOut += row.tokensOut;
		costMicros += row.costMicros;
		if (row.usedSharedKey) sharedCostMicros += row.costMicros;
		if (isPlanFeature(row.feature)) {
			planCalls += 1;
			if (row.usedSharedKey) sharedPlanCalls += 1;
		} else if (isChatQuotaFeature(row.feature)) {
			chatCalls += 1;
			if (row.usedSharedKey) sharedChatCalls += 1;
		}
		const agg = byFeatureMap.get(row.feature) ?? { calls: 0, costMicros: 0 };
		agg.calls += 1;
		agg.costMicros += row.costMicros;
		byFeatureMap.set(row.feature, agg);
	}

	return {
		todayDay: today,
		limits: {
			dailyChatLimit: limits.dailyChatLimit,
			dailyPlanLimit: limits.dailyPlanLimit,
			userDailyBudgetFen: limits.userDailyBudgetFen,
			maxToolCallsPerTurn: limits.maxToolCallsPerTurn,
		},
		usedToday: {
			chatCalls,
			planCalls,
			sharedChatCalls,
			sharedPlanCalls,
			tokensIn,
			tokensOut,
			costFen: Math.round(costMicros / 10_000),
		},
		remainingSharedQuota: {
			chatCalls: Math.max(0, limits.dailyChatLimit - sharedChatCalls),
			planCalls: Math.max(0, limits.dailyPlanLimit - sharedPlanCalls),
			userBudgetFen: Math.max(
				0,
				limits.userDailyBudgetFen - Math.round(sharedCostMicros / 10_000),
			),
		},
		byFeature: [...byFeatureMap.entries()].map(([feature, val]) => ({
			feature,
			calls: val.calls,
			costFen: Math.round(val.costMicros / 10_000),
		})),
	};
}

export function anonymizeUserQuotaLedger(userId: string): void {
	for (const row of memoryLedger) {
		if (row.userId === userId) {
			row.userId = "__deleted__";
		}
	}
	for (const [rid, entry] of inFlightReservations.entries()) {
		if (entry.userId === userId) {
			inFlightReservations.delete(rid);
		}
	}
}

export function resetQuotaLedgerForTests(): void {
	memoryLedger.length = 0;
	inFlightReservations.clear();
}
