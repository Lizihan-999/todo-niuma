import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import {
	chatPlain,
	chatStream,
	chatTools,
	getDefaultTextModel,
	type AgentChatMessage,
	type ChatPlainOutcome,
	type ChatToolsOutcome,
	type ParsedToolCall,
	type UsageInfo,
} from '../ai/client.js';
import { resolveUserKey } from '../ai/user-key.js';
import { getQuotaLimits } from '../ai/quota.js';
import { recordAiSignal } from '../observability.js';
import { AGENT_TOOLS, WRITE_MEMORY_MAX_PER_TURN, buildToolDefs } from '../agent/tools.js';
import type { ToolRunResult } from '../agent/tools.js';
import { executeWithEffectPolicy } from '../agent/effect-policy.js';
import { WriteBudget } from '../agent/write-budget.js';
import { DATA_FENCE } from '../agent/persona.js';
import { getMcpDegradedStatus, isExternalMcpToolReadOnly } from '../agent/mcp-bridge.js';
import type { AgentEvent, AgentResult, ToolTraceEntry, UsageSum } from '../agent/loop.js';
import { MemoryRepo } from '../memory-repo.js';
import { KbRepo } from '../kb-repo.js';
import type { TodoRepo } from '../repo.js';
import { runtimePool } from '../db/pg-pool.js';
import { buildChatContext } from './context.js';
import { asksToSaveMemory, needsMemoryCompensation, verifiedMemoryReply } from './memory-ack.js';
import { ChatRepo, type ChatSession } from '../chat-repo.js';
import type { ChatTurnRepo } from './turn-repo.js';
import type { ChatToolEffects } from '../agent-runtime/tool-effects.js';

const ChatState = Annotation.Root({
	runId: Annotation<string>(),
	userId: Annotation<string>(),
	message: Annotation<string>(),
	model: Annotation<string | undefined>(),
	messages: Annotation<AgentChatMessage[]>(),
	round: Annotation<number>(),
	pending: Annotation<ParsedToolCall[]>(),
	reply: Annotation<string>(),
	toolTrace: Annotation<ToolTraceEntry[]>(),
	activeSkills: Annotation<string[]>({
		reducer: (prev, next) => {
			const merged = new Set([...(prev ?? []), ...(next ?? [])]);
			return [...merged];
		},
		default: () => [],
	}),
	writeBudgetUsed: Annotation<number>({
		reducer: (_prev, next) => next,
		default: () => 0,
	}),
	usage: Annotation<UsageSum>(),
	finalModel: Annotation<string>(),
	streamed: Annotation<boolean>(),
});

function emptyUsage(): UsageSum {
	return { byModel: {}, usageComplete: true, prompt_tokens: 0, completion_tokens: 0 };
}
function addUsage(sum: UsageSum, usage: UsageInfo | undefined, model: string): UsageSum {
	const next: UsageSum = { ...sum, byModel: { ...sum.byModel } };
	if (!usage) {
		next.usageComplete = false;
		return next;
	}
	const previous = next.byModel[model] ?? { prompt_tokens: 0, completion_tokens: 0 };
	next.byModel[model] = {
		prompt_tokens: previous.prompt_tokens + usage.prompt_tokens,
		completion_tokens: previous.completion_tokens + usage.completion_tokens,
	};
	next.prompt_tokens += usage.prompt_tokens;
	next.completion_tokens += usage.completion_tokens;
	return next;
}

const savers = new WeakMap<object, PostgresSaver>();
function saver(): PostgresSaver {
	const pool = runtimePool();
	let current = savers.get(pool);
	if (!current) {
		current = new PostgresSaver(pool, undefined, { schema: 'agent_runtime' });
		savers.set(pool, current);
	}
	return current;
}

export async function runChatGraph(input: {
	runId: string;
	userId: string;
	userName: string;
	message: string;
	session: ChatSession;
	apiKey?: string;
	model?: string;
	repo: TodoRepo;
	turns: ChatTurnRepo;
	signal: AbortSignal;
	onEvent?: (event: AgentEvent) => void;
	onDelta?: (delta: string) => void;
	buildContext?: () => Promise<AgentChatMessage[]>;
	toolEffects?: ChatToolEffects;
}): Promise<AgentResult> {
	let cachedKey = input.apiKey;
	const getKey = async (): Promise<string> => {
		if (!cachedKey) cachedKey = await resolveUserKey(input.repo, input.userId);
		return cachedKey;
	};
	const budget = new WriteBudget(WRITE_MEMORY_MAX_PER_TURN);
	const tools = new Map(AGENT_TOOLS.map((tool) => [tool.name, tool]));
	const memoryRepo = new MemoryRepo();
	const chatRepo = new ChatRepo();
	const kb = new KbRepo();
	const signal = AbortSignal.any([input.signal, AbortSignal.timeout(200_000)]);
	const trace = async <T>(step: string, work: () => Promise<T>): Promise<T> => {
		const started = Date.now();
		try {
			const result = await work();
			await input.turns.db
				.query(
					"INSERT INTO chat_step_events (run_id,step,status,duration_ms) VALUES ($1,$2,'ok',$3)",
					[input.runId, step, Date.now() - started],
				)
				.catch(() => undefined);
			return result;
		} catch (error) {
			await input.turns.db
				.query(
					"INSERT INTO chat_step_events (run_id,step,status,duration_ms,error_code) VALUES ($1,$2,'failed',$3,$4)",
					[
						input.runId,
						step,
						Date.now() - started,
						(error as { code?: string })?.code ?? 'STEP_FAILED',
					],
				)
				.catch(() => undefined);
			throw error;
		}
	};

	const graph = new StateGraph(ChatState)
		.addNode('context', async () =>
			trace('context', async () => {
				const key = await getKey();
				const baseMessages = input.buildContext
					? await input.buildContext()
					: await buildChatContext({
							chatRepo,
							kb,
							apiKey: key,
							userId: input.userId,
							userName: input.userName,
							message: input.message,
							session: input.session,
						});
				const degradedMcp = getMcpDegradedStatus();
				const messages =
					degradedMcp.length > 0
						? [
								...baseMessages,
								{
									role: 'system' as const,
									content: `【外部 MCP 状态提示】以下外部服务暂时不可用：${degradedMcp.map((s) => s.name).join('、')}，请勿编造其数据。`,
								},
							]
						: baseMessages;
				return { messages };
			}),
		)
		.addNode('modelCall', async (state) =>
			trace('model', async () => {
				const key = await getKey();
				const degrade = async (original: unknown) => {
					try {
						const fallback = await chatPlain(key, state.messages, {
							model: state.model,
							signal,
						});
						return {
							reply: `（军师掐指一算：刚才掐算太久差点超时，这段是拿手头已有情报补的收尾，凑合看。）\n${fallback.content || '军师一时语塞，没憋出话来——主人再给点线索？'}`,
							pending: [],
							streamed: false,
							finalModel: fallback.model,
							usage: addUsage(state.usage, fallback.usage, fallback.model),
						};
					} catch {
						throw original;
					}
				};
				const maxToolCallsPerTurn = getQuotaLimits().maxToolCallsPerTurn;
				const final =
					state.round >= 3 ||
					state.toolTrace.length >= maxToolCallsPerTurn ||
					process.env.AI_AGENT === 'off';
				if (final) {
					const streamed = !!input.onDelta && !asksToSaveMemory(state.message);
					let outcome: ChatPlainOutcome;
					try {
						outcome = streamed
							? await chatStream(
									key,
									state.messages,
									{ model: state.model, signal },
									input.onDelta!,
								)
							: await chatPlain(key, state.messages, { model: state.model, signal });
					} catch (error) {
						return degrade(error);
					}
					return {
						reply: outcome.content || '军师一时语塞，没憋出话来——主人再给点线索？',
						pending: [],
						streamed: streamed && !!outcome.content,
						finalModel: outcome.model,
						usage: addUsage(state.usage, outcome.usage, outcome.model),
					};
				}
				let outcome: ChatToolsOutcome;
				try {
					outcome = await chatTools(key, state.messages, buildToolDefs(), {
						model: state.model,
						signal,
					});
				} catch (error) {
					return degrade(error);
				}
				const messages: AgentChatMessage[] = outcome.toolCalls.length
					? [
							...state.messages,
							{
								role: 'assistant',
								content: outcome.content || null,
								tool_calls: outcome.toolCalls.map((call) => ({
									id: call.id,
									type: 'function',
									function: {
										name: call.name,
										arguments: JSON.stringify(call.arguments),
									},
								})),
							},
						]
					: state.messages;
				return {
					messages,
					pending: outcome.toolCalls,
					reply: outcome.toolCalls.length
						? ''
						: outcome.content || '军师一时语塞，没憋出话来——主人再给点线索？',
					finalModel: outcome.model,
					usage: addUsage(state.usage, outcome.usage, outcome.model),
				};
			}),
		)
		.addNode('tools', async (state) =>
			trace('tools', async () => {
				const key = await getKey();
				budget.used = state.writeBudgetUsed ?? 0;
				const maxToolCallsPerTurn = getQuotaLimits().maxToolCallsPerTurn;
				const remainingBudget = Math.max(0, maxToolCallsPerTurn - state.toolTrace.length);
				const callsToExecute = state.pending.slice(0, remainingBudget);
				const overflowCalls = state.pending.slice(remainingBudget);
				const executed = await executeWithEffectPolicy(
					callsToExecute,
					(call) => {
						if (call.name === 'call_external_mcp') {
							const srv =
								typeof call.arguments.server === 'string'
									? call.arguments.server.trim()
									: '';
							const tn =
								typeof call.arguments.tool_name === 'string'
									? call.arguments.tool_name.trim()
									: '';
							return isExternalMcpToolReadOnly(srv, tn) ? 'read' : 'write';
						}
						return tools.get(call.name)?.effect ?? 'read';
					},
					async (call) => {
						input.onEvent?.({
							type: 'tool_start',
							name: call.name,
							brief: JSON.stringify(call.arguments).slice(0, 80),
						});
						let output: ToolRunResult;
						try {
							const tool = tools.get(call.name);
							output = tool
								? await tool.run(call.arguments, {
										userId: state.userId,
										repo: input.repo,
										apiKey: key,
										memoryRepo,
										writeBudget: budget,
										sessionId: input.session.id,
										model: state.model,
										turnId: state.runId,
										toolCallId: call.id,
										toolEffects: input.toolEffects,
									})
								: { ok: false, error: `未知工具：${call.name}` };
						} catch (error) {
							if ((error as { code?: string })?.code === 'TURN_OUTCOME_UNKNOWN')
								throw error;
							output = {
								ok: false,
								error: `执行出错：${error instanceof Error ? error.message : String(error)}`,
							};
						}
						input.onEvent?.({
							type: 'tool_result',
							name: call.name,
							brief: output.summary ?? (output.ok ? '办妥' : '没办成'),
						});
						return { call, output };
					},
				);
				const messages = [...state.messages];
				const toolTrace = [...state.toolTrace];
				const newlyActivatedSkills: string[] = [];
				for (const { call, output } of executed) {
					const ok = output.ok !== false;
					if (call.name === 'activate_skill' && ok) {
						const skillId = (output.skill as { id?: string } | undefined)?.id;
						if (skillId && !newlyActivatedSkills.includes(skillId)) {
							newlyActivatedSkills.push(skillId);
						}
					}
					recordAiSignal(ok ? 'tool_ok' : 'tool_fail');
					toolTrace.push({
						name: call.name,
						args: call.arguments,
						ok,
						brief: output.summary ?? (ok ? '办妥' : '没办成'),
					});
					messages.push({
						role: 'tool',
						tool_call_id: call.id,
						name: call.name,
						content: `${DATA_FENCE}${JSON.stringify(output)}`,
					});
				}
				for (const skippedCall of overflowCalls) {
					messages.push({
						role: 'tool',
						tool_call_id: skippedCall.id,
						name: skippedCall.name,
						content: `${DATA_FENCE}${JSON.stringify({
							ok: false,
							error: `已达到单回合工具调用上限（${maxToolCallsPerTurn}），请直接整合已有信息答复`,
						})}`,
					});
				}
				return {
					messages,
					toolTrace,
					writeBudgetUsed: budget.used,
					...(newlyActivatedSkills.length > 0
						? { activeSkills: newlyActivatedSkills }
						: {}),
					pending: [],
					round: state.round + 1,
				};
			}),
		)
		.addNode('memory', async (state) =>
			trace('memory', async () => {
				if (
					process.env.AI_AGENT === 'off' ||
					!needsMemoryCompensation(state.message) ||
					state.toolTrace.some((entry) => entry.name === 'write_memory' && entry.ok)
				)
					return {};
				const maxToolCallsPerTurn = getQuotaLimits().maxToolCallsPerTurn;
				budget.used = state.writeBudgetUsed ?? 0;
				if (budget.used >= budget.max || state.toolTrace.length >= maxToolCallsPerTurn) {
					return {};
				}
				const key = await getKey();
				const def = buildToolDefs().filter((item) => item.function.name === 'write_memory');
				const outcome = await chatTools(
					key,
					[
						{
							role: 'system',
							content: '先调用 write_memory 真正保存用户信息，不要只口头确认。',
						},
						{ role: 'user', content: state.message },
					],
					def,
					{ model: state.model, signal },
				).catch(() => null);
				if (!outcome) return {};
				const cp3Remaining = Math.max(0, maxToolCallsPerTurn - state.toolTrace.length);
				const toolTrace = [...state.toolTrace];
				for (const call of outcome.toolCalls
					.filter((item) => item.name === 'write_memory')
					.slice(0, cp3Remaining)) {
					let output: ToolRunResult;
					try {
						output = await tools.get('write_memory')!.run(call.arguments, {
							userId: state.userId,
							repo: input.repo,
							apiKey: key,
							memoryRepo,
							writeBudget: budget,
							turnId: state.runId,
							toolCallId: call.id,
							toolEffects: input.toolEffects,
							sessionId: input.session.id,
							model: outcome.model,
						});
					} catch (error) {
						if ((error as { code?: string })?.code === 'TURN_OUTCOME_UNKNOWN')
							throw error;
						output = {
							ok: false,
							error: error instanceof Error ? error.message : String(error),
						};
					}
					const brief = output.summary ?? (output.ok ? '办妥' : '没办成');
					const ok = output.ok !== false;
					toolTrace.push({
						name: call.name,
						args: call.arguments,
						ok,
						brief,
					});
					input.onEvent?.({
						type: 'tool_result',
						name: call.name,
						brief,
					});
				}
				return {
					toolTrace,
					writeBudgetUsed: budget.used,
					usage: addUsage(state.usage, outcome.usage, outcome.model),
				};
			}),
		)
		.addNode('persist', async (state) =>
			trace('persist', async () => {
				const raw = {
					reply: state.reply,
					toolTrace: state.toolTrace,
					usageSum: state.usage,
					finalModel: state.finalModel,
				};
				const verified = asksToSaveMemory(state.message) ? verifiedMemoryReply(raw) : raw;
				await input.turns.finish(state.runId, state.userId, input.session.id, verified);
				if (input.onDelta && !asksToSaveMemory(state.message) && !state.streamed)
					input.onDelta(verified.reply);
				return { reply: verified.reply };
			}),
		)
		.addEdge(START, 'context')
		.addEdge('context', 'modelCall')
		.addConditionalEdges(
			'modelCall',
			(state) =>
				state.pending.length
					? 'tools'
					: process.env.AI_AGENT === 'off'
						? 'persist'
						: 'memory',
			['tools', 'memory', 'persist'],
		)
		.addEdge('tools', 'modelCall')
		.addEdge('memory', 'persist')
		.addEdge('persist', END)
		.compile({ checkpointer: saver() });
	const state = await graph.invoke(
		{
			runId: input.runId,
			userId: input.userId,
			message: input.message,
			model: input.model,
			messages: [],
			round: 0,
			pending: [],
			reply: '',
			toolTrace: [],
			activeSkills: [],
			writeBudgetUsed: 0,
			usage: emptyUsage(),
			finalModel: input.model ?? getDefaultTextModel(),
			streamed: false,
		},
		{ configurable: { thread_id: input.runId }, durability: 'sync', signal },
	);
	return {
		reply: state.reply,
		toolTrace: state.toolTrace,
		usageSum: state.usage,
		finalModel: state.finalModel,
	};
}
