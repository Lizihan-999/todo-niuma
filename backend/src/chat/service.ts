import { runAgent, type AgentEvent, type AgentResult } from '../agent/loop.js';
import { authorizeAiCall, recordAiUsage } from '../ai/quota.js';
import { getDefaultTextModel } from '../ai/client.js';
import { ChatRepo, type ChatSession } from '../chat-repo.js';
import { KbRepo } from '../kb-repo.js';
import type { TodoRepo } from '../repo.js';
import { buildChatContext } from './context.js';
import { persistOutcome } from './persistence.js';
import { maybeSummarize } from './summarizer.js';
import { asksToSaveMemory, verifiedMemoryReply } from './memory-ack.js';
import type { ChatTurnRepo } from './turn-repo.js';
import { runChatGraph } from './graph.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PreparedChatTurn {
	session: ChatSession;
	userMessage: string;
	userName?: string;
	apiKey: string;
	usedSharedKey?: boolean;
	reservationId?: string;
	prevCount: number;
	messages: Awaited<ReturnType<typeof buildChatContext>>;
}

export class ChatService {
	readonly chatRepo = new ChatRepo();
	readonly kb = new KbRepo();

	constructor(private readonly repo: TodoRepo) {}

	async prepare(input: {
		userId: string;
		userName: string;
		message: string;
		sessionId?: string;
		deferContext?: boolean;
	}): Promise<PreparedChatTurn> {
		const { apiKey, usedSharedKey, reservationId } = await authorizeAiCall(
			this.repo,
			input.userId,
			'chat',
		);
		let session: ChatSession;
		try {
			if (input.sessionId) {
				if (!UUID_RE.test(input.sessionId)) throw sessionNotFound(input.sessionId);
				const found = await this.chatRepo.getSession(input.userId, input.sessionId);
				if (!found) throw sessionNotFound(input.sessionId);
				session = found;
			} else {
				session = await this.chatRepo.createSession(
					input.userId,
					input.message.trim().slice(0, 30),
				);
			}
			const messages = input.deferContext
				? []
				: await buildChatContext({
						chatRepo: this.chatRepo,
						kb: this.kb,
						apiKey,
						userId: input.userId,
						userName: input.userName,
						message: input.message,
						session,
					});
			await this.chatRepo.addMessage(session.id, { role: 'user', content: input.message });
			await this.chatRepo.touchSession(session.id);
			return {
				session,
				userMessage: input.message,
				userName: input.userName,
				apiKey,
				usedSharedKey,
				reservationId,
				prevCount: session.msgCount + 1,
				messages,
			};
		} catch (err) {
			await recordAiUsage({
				userId: input.userId,
				feature: 'chat',
				model: getDefaultTextModel(),
				usedSharedKey,
				reservationId,
				latencyMs: 0,
				status: 'failed',
				errorCode: (err as { code?: string })?.code,
			}).catch(() => undefined);
			throw err;
		}
	}

	async execute(input: {
		prepared: PreparedChatTurn;
		userId: string;
		model?: string;
		signal: AbortSignal;
		onEvent?: (event: AgentEvent) => void;
		onDelta?: (delta: string) => void;
		turn?: { runId: string; repo: ChatTurnRepo };
	}): Promise<AgentResult> {
		const { prepared } = input;
		const started = Date.now();
		const explicitMemoryIntent = asksToSaveMemory(prepared.userMessage);
		const useGraph = !!input.turn && process.env.AI_CHAT_GRAPH === 'on';
		let result: AgentResult;
		try {
			result = useGraph
				? await runChatGraph({
						runId: input.turn!.runId,
						turns: input.turn!.repo,
						userId: input.userId,
						userName: prepared.userName ?? '',
						message: prepared.userMessage,
						session: prepared.session,
						apiKey: prepared.apiKey,
						repo: this.repo,
						...(input.model ? { model: input.model } : {}),
						signal: input.signal,
						...(input.onEvent ? { onEvent: input.onEvent } : {}),
						...(input.onDelta ? { onDelta: input.onDelta } : {}),
					})
				: await runAgent({
						apiKey: prepared.apiKey,
						userId: input.userId,
						sessionId: prepared.session.id,
						repo: this.repo,
						messages: prepared.messages,
						...(input.model ? { model: input.model } : {}),
						signal: input.signal,
						...(input.onEvent ? { onEvent: input.onEvent } : {}),
						...(input.turn ? { turnId: input.turn.runId } : {}),
						// A memory acknowledgement must wait for the tool result before reaching SSE.
						...(input.onDelta
							? {
									onDelta: explicitMemoryIntent
										? (_delta: string) => undefined
										: input.onDelta,
								}
							: {}),
					});
		} catch (err) {
			await recordAiUsage({
				userId: input.userId,
				feature: 'chat',
				model: input.model ?? getDefaultTextModel(),
				usedSharedKey: Boolean(prepared.usedSharedKey),
				reservationId: prepared.reservationId,
				latencyMs: Date.now() - started,
				status: 'failed',
				errorCode: (err as { code?: string })?.code,
			}).catch(() => undefined);
			throw err;
		}
		const verified = explicitMemoryIntent ? verifiedMemoryReply(result) : result;
		if (useGraph) {
			/* persist node committed the result and messages in one transaction */
		} else if (input.turn)
			await input.turn.repo.finish(
				input.turn.runId,
				input.userId,
				prepared.session.id,
				verified,
			);
		else await persistOutcome(this.chatRepo, prepared.session.id, verified);
		if (explicitMemoryIntent) input.onDelta?.(verified.reply);
		await Promise.race([
			maybeSummarize({
				chatRepo: this.chatRepo,
				apiKey: prepared.apiKey,
				userId: input.userId,
				usedSharedKey: Boolean(prepared.usedSharedKey),
				sessionId: prepared.session.id,
				prevCount: prepared.prevCount,
				newCount: prepared.prevCount + verified.toolTrace.length + 1,
				oldSummary: prepared.session.summary,
				signal: input.signal,
			}),
			new Promise<void>((resolve) => setTimeout(resolve, 6_000)),
		]).catch(() => undefined);
		await recordAiUsage({
			userId: input.userId,
			feature: 'chat',
			model: verified.finalModel,
			usedSharedKey: Boolean(prepared.usedSharedKey),
			reservationId: prepared.reservationId,
			tokensIn: verified.usageSum.prompt_tokens,
			tokensOut: verified.usageSum.completion_tokens,
			latencyMs: Date.now() - started,
			status: 'ok',
		});
		return verified;
	}
}

function sessionNotFound(id: string): Error & { status: number } {
	return Object.assign(new Error(`session not found: ${id}`), { status: 404 });
}
