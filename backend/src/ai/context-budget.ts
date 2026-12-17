import type { MemoryPriority, MemorySource } from './memory-governance.js';

export const DEFAULT_CONTEXT_BUDGET_TOKENS = 4000;
export const CHITCHAT_TARGET_TOKENS = 850;

export const PARTITION_LIMITS = {
	P0_MAX: 1100,
	P1_MAX: 550,
	P2_MAX: 500,
	P3_MAX: 350,
	P4_MAX: 700,
} as const;

export interface BudgetedConstraintItem {
	id?: string;
	kind: string;
	content: string;
	priority?: MemoryPriority;
	source?: MemorySource;
	createdAt?: string;
}

export function getContextBudgetTokens(): number {
	const raw = process.env.AI_CONTEXT_BUDGET_TOKENS;
	if (!raw) return DEFAULT_CONTEXT_BUDGET_TOKENS;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed > 0
		? Math.floor(parsed)
		: DEFAULT_CONTEXT_BUDGET_TOKENS;
}

/**
 * 确定性 BPE 近似 Token 估算器（中文字符约 0.75 token，ASCII/数字约 0.28 token）。
 */
export function estimateTokens(text: string): number {
	if (!text) return 0;
	let hanCount = 0;
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code >= 0x4e00 && code <= 0x9fff) hanCount += 1;
	}
	const otherCount = text.length - hanCount;
	return Math.max(1, Math.ceil(hanCount * 0.75 + otherCount / 3.5));
}

export function trimToTokenBudget(text: string, maxTokens: number): string {
	if (!text || maxTokens <= 0) return '';
	if (estimateTokens(text) <= maxTokens) return text;
	// 按比例收敛截断
	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (estimateTokens(text.slice(0, mid)) <= maxTokens) low = mid;
		else high = mid - 1;
	}
	const sliced = text.slice(0, low).trimEnd();
	return sliced.length < text.length && sliced.length > 0 ? `${sliced}…` : sliced;
}

const SOURCE_RANK: Record<MemorySource, number> = {
	user_explicit: 4,
	blocker_feedback: 3,
	plan_edit: 2,
	agent: 1,
};

const PRIORITY_RANK: Record<MemoryPriority, number> = {
	hard: 3,
	normal: 2,
	low: 1,
};

/**
 * 对 P2 硬约束与有效偏好执行确定性排序和预算裁剪：
 * 1. priority='hard' 优先
 * 2. source: user_explicit > blocker_feedback > plan_edit > agent
 * 3. createdAt 倒序
 * 若超出 P2_MAX 预算则确定性截断并记录告警，绝不静默随机丢弃。
 */
export function formatPartitionedConstraints(
	items: BudgetedConstraintItem[],
	maxTokens: number = PARTITION_LIMITS.P2_MAX,
): { text: string; includedCount: number; droppedCount: number } {
	if (items.length === 0) return { text: '', includedCount: 0, droppedCount: 0 };

	const sorted = [...items].sort((a, b) => {
		const pa = PRIORITY_RANK[a.priority ?? 'normal'] ?? 2;
		const pb = PRIORITY_RANK[b.priority ?? 'normal'] ?? 2;
		if (pa !== pb) return pb - pa;
		const sa = SOURCE_RANK[a.source ?? 'agent'] ?? 1;
		const sb = SOURCE_RANK[b.source ?? 'agent'] ?? 1;
		if (sa !== sb) return sb - sa;
		const ta = Date.parse(a.createdAt ?? '');
		const tb = Date.parse(b.createdAt ?? '');
		return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
	});

	const lines: string[] = [];
	let usedTokens = 0;
	for (const item of sorted) {
		const tag = item.priority === 'hard' ? '硬约束' : item.kind;
		let line = `- [${tag}] ${item.content}`;
		let lineTokens = estimateTokens(line) + 1;
		if (lines.length === 0 && lineTokens > maxTokens) {
			line = trimToTokenBudget(line, Math.max(24, maxTokens));
			lineTokens = estimateTokens(line) + 1;
		}
		if (usedTokens + lineTokens > maxTokens && lines.length > 0) {
			break;
		}
		lines.push(line);
		usedTokens += lineTokens;
	}

	const droppedCount = sorted.length - lines.length;
	if (droppedCount > 0) {
		console.warn(
			`[context-budget] P2 constraints capped at ${maxTokens} tokens (${droppedCount} lower-priority items omitted)`,
		);
	}
	return {
		text: lines.join('\n'),
		includedCount: lines.length,
		droppedCount,
	};
}

/**
 * 裁剪历史对话窗口（保留最新轮次优先），确保总上下文不超过 4000-token（或闲聊 <=850 token）预算。
 */
export function fitConversationHistory<T extends { role: string; content: unknown }>(
	history: T[],
	remainingTokens: number,
): T[] {
	if (history.length === 0 || remainingTokens <= 0) return [];
	const selected: T[] = [];
	let used = 0;
	for (let i = history.length - 1; i >= 0; i -= 1) {
		const msg = history[i];
		const text =
			typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
		const cost = estimateTokens(text) + 4;
		if (used + cost > remainingTokens) {
			if (selected.length === 0 && typeof msg.content === 'string') {
				const clipped = trimToTokenBudget(text, Math.max(32, remainingTokens - 4));
				if (clipped) selected.push({ ...msg, content: clipped });
			}
			break;
		}
		selected.push(msg);
		used += cost;
	}
	return selected.reverse();
}
