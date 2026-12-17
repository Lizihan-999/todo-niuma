import { chatPlain, type AgentChatMessage, type ChatPlainOutcome } from '../ai/client.js';
import { estimateAiCostFromTexts, recordAiUsage } from '../ai/quota.js';
import { SUMMARIZER_PROMPT } from '../agent/persona.js';
import type { ChatRepo } from '../chat-repo.js';
import { HISTORY_LIMIT } from './context.js';

const SUMMARY_EVERY = 24;
const SUMMARIZE_TRANSCRIPT_MAX = 6000;
const SUMMARY_MAX_CHARS = 300;
const SUMMARIZE_TIMEOUT_MS = 20_000;
const SUMMARIZE_RETRY_BACKOFF_MS = 1_000;

async function callSummarizer(
	apiKey: string,
	prompt: AgentChatMessage[],
	signal: AbortSignal,
): Promise<ChatPlainOutcome> {
	const summarizeSignal = AbortSignal.any([signal, AbortSignal.timeout(SUMMARIZE_TIMEOUT_MS)]);
	try {
		return await chatPlain(apiKey, prompt, { signal: summarizeSignal });
	} catch (firstErr) {
		if (summarizeSignal.aborted) throw firstErr;
		await new Promise((resolve) => setTimeout(resolve, SUMMARIZE_RETRY_BACKOFF_MS));
		return await chatPlain(apiKey, prompt, { signal: summarizeSignal });
	}
}

function formatRowForSummary(row: { role: string; content: string }): string | null {
	if (row.role === 'tool') {
		try {
			const parsed = JSON.parse(row.content) as {
				name?: unknown;
				ok?: unknown;
				brief?: unknown;
			};
			if (
				parsed.ok !== false &&
				typeof parsed.name === 'string' &&
				[
					'create_task',
					'complete_task',
					'update_task',
					'propose_goal_plan',
					'replan_goal_plan',
					'record_blocker',
					'write_memory',
				].includes(parsed.name) &&
				typeof parsed.brief === 'string'
			) {
				return `[工具执行:${parsed.name}] ${parsed.brief}`;
			}
		} catch {
			return null;
		}
		return null;
	}
	return `${row.role === 'user' ? '主人' : '军师'}：${row.content}`;
}

export async function maybeSummarize(input: {
	chatRepo: ChatRepo;
	apiKey: string;
	userId?: string;
	usedSharedKey?: boolean;
	sessionId: string;
	prevCount: number;
	newCount: number;
	oldSummary: string | null;
	signal: AbortSignal;
}): Promise<void> {
	if (Math.floor(input.newCount / SUMMARY_EVERY) <= Math.floor(input.prevCount / SUMMARY_EVERY))
		return;
	const started = Date.now();
	try {
		const rows = await input.chatRepo.listMessages(input.sessionId, { limit: HISTORY_LIMIT });
		const transcript = rows
			.map(formatRowForSummary)
			.filter((line): line is string => Boolean(line))
			.join('\n')
			.slice(-SUMMARIZE_TRANSCRIPT_MAX);
		const promptText = `${input.oldSummary ? `旧摘要：${input.oldSummary}\n\n` : ''}最近对话：\n${transcript}\n\n请输出压缩后的摘要。`;
		const prompt: AgentChatMessage[] = [
			{ role: 'system', content: SUMMARIZER_PROMPT },
			{
				role: 'user',
				content: promptText,
			},
		];
		const outcome = await callSummarizer(input.apiKey, prompt, input.signal);
		const summary = outcome.content.trim();
		if (summary !== '')
			await input.chatRepo.setSummary(input.sessionId, summary.slice(0, SUMMARY_MAX_CHARS));
		if (input.userId) {
			const est = estimateAiCostFromTexts(promptText, summary);
			await recordAiUsage({
				userId: input.userId,
				feature: 'chat',
				model: outcome.model,
				usedSharedKey: Boolean(input.usedSharedKey),
				tokensIn: outcome.usage?.prompt_tokens ?? est.tokensIn,
				tokensOut: outcome.usage?.completion_tokens ?? est.tokensOut,
				latencyMs: Date.now() - started,
				status: 'ok',
			}).catch(() => undefined);
		}
	} catch {
		// Summarization is optional and must not interrupt the answer.
	}
}
