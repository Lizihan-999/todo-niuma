import type { AgentResult } from '../agent/loop.js';
import type { ChatRepo, MessageInput } from '../chat-repo.js';

/** Store the tool trace and answer before acknowledging a completed turn. */
export async function persistOutcome(
	chatRepo: ChatRepo,
	sessionId: string,
	result: AgentResult,
): Promise<void> {
	const inputs: MessageInput[] = result.toolTrace.map((entry) => ({
		role: 'tool',
		content: JSON.stringify(entry),
	}));
	inputs.push({
		role: 'assistant',
		content: result.reply,
		...(result.toolTrace.length > 0 ? { toolCalls: result.toolTrace } : {}),
		usageDetails: result.usageSum,
		tokensIn: result.usageSum.prompt_tokens,
		tokensOut: result.usageSum.completion_tokens,
	});
	await chatRepo.addMessages(sessionId, inputs);
	await chatRepo.touchSession(sessionId, inputs.length);
}
