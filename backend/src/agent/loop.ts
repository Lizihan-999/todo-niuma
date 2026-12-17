/**
 * 四期阶段 3：Agent 工具循环（Harness 核心）。
 * - while 上限 4 轮：chatTools → 有 toolCalls 就 Promise.all 并行执行（单工具 try/catch，
 *   错误序列化为 tool 结果喂回一次）→ 无 toolCalls 收敛返回；末轮（第 4 轮）强制不带 tools 直答。
 * - 整轮 AbortSignal 截止 200s（叠加路由层 265s 请求预算，平台 300s 留余量）；超时/异常降级：用已获得的工具结果 + 历史
 *   做一次无工具 chatPlain 收尾，附梗式说明，绝不向前端抛新错误语义。
 * - AI_AGENT=off 逃生门：直接单轮 chatPlain（普通陪聊，无工具）。
 * - onEvent 供 SSE 工具进度帧；onDelta 存在时最终答复走 chatStream 真流式（未流式的收敛答复
 *   由路由层以整帧补发）。
 * - CP3 后置补偿：主循环结束后，若用户消息命中记忆写入意图但无成功 write_memory 工具调用，
 *   强制追加一轮受限工具轮（bounded 1 轮，仅暴露 write_memory），确保记忆落库。
 */
import {
	chatPlain,
	chatStream,
	chatTools,
	getDefaultTextModel,
	type AgentChatMessage,
	type ChatToolDef,
	type ChatToolsOutcome,
	type UsageInfo,
} from '../ai/client.js';
import { MemoryRepo } from '../memory-repo.js';
import { flagOff } from '../flags.js';
import type { TodoRepo } from '../repo.js';
import {
	AGENT_TOOLS,
	WRITE_MEMORY_MAX_PER_TURN,
	buildToolDefs,
	type ToolRunResult,
} from './tools.js';
import { DATA_FENCE } from './persona.js';
import { getMcpDegradedStatus, isExternalMcpToolReadOnly } from './mcp-bridge.js';
import { executeWithEffectPolicy } from './effect-policy.js';
import { WriteBudget } from './write-budget.js';
import { getQuotaLimits } from '../ai/quota.js';
import { recordAiSignal } from '../observability.js';
import type { UsageSum } from '../agent-runtime/types.js';
export type { UsageSum } from '../agent-runtime/types.js';

/** 循环轮数上限（前 3 轮可带工具，第 4 轮强制直答收尾） */
export const MAX_AGENT_ROUNDS = 4;

/** 整轮截止 200 秒（C5：从 240s 下调，叠加路由层 REQUEST_BUDGET_MS=265s 请求预算，双保险卡在 Vercel 300s 内） */
export const AGENT_DEADLINE_MS = 200_000;

/** 降级收尾的梗式说明（拼在兜底答复前） */
const DEGRADE_NOTE =
	'（军师掐指一算：刚才掐算太久差点超时，这段是拿手头已有情报补的收尾，凑合看。）';

/** 收敛轮模型没吐字时的兜底文案 */
const EMPTY_REPLY_FALLBACK = '军师一时语塞，没憋出话来——主人再给点线索？';

/**
 * CP3：记忆写入意图检测正则（克制范围，避免误判）。
 * 命中任一模式即认为用户有明确的记忆写入意图。
 */
const MEMORY_INTENT_RE =
	/(?:记住|记一下|帮我记|别忘了|记好|你记着|帮我记一下|我对.{1,30}过敏|我喜欢|我讨厌|我不吃|我不喜欢|我习惯|我偏好|以后都|每次都要|别再提醒|不要再提醒)/;

/** CP3 补偿轮的强化系统指令（仅限补偿轮使用，不进入常规对话） */
const COMPENSATION_SYSTEM = `你是记忆落库执行器。用户的消息包含需要长期记住的信息，但上一轮未成功调用 write_memory 工具。
你现在必须立即调用 write_memory 将该信息落库。

规则：
1. 从用户原始消息中提取需要记住的核心信息，用简洁中文概括（≤500 字）；
2. kind 选择：个人事实/身份/过敏→fact，喜好/厌恶/偏好→preference，行为习惯/规律→observation；
3. 必须调用 write_memory 工具，不得只输出文本；
4. 如果信息包含多个独立记忆点，最多记 2 条（受预算限制）。`;

export interface AgentEvent {
	type: 'tool_start' | 'tool_result';
	name: string;
	brief: string;
}

export interface ToolTraceEntry {
	name: string;
	args: Record<string, unknown>;
	ok: boolean;
	brief: string;
}

export interface AgentRunDeps {
	apiKey: string;
	userId: string;
	sessionId?: string;
	turnId?: string;
	repo: TodoRepo;
	/** 已装配好的消息列（system + 摘要 + 历史 + 本轮用户消息），循环不改动原数组 */
	messages: AgentChatMessage[];
	/** 用户显式选模时全程沿用；缺省走 getAgentLoopModel（chatTools 内部默认） */
	model?: string;
	/** 外接中止（客户端断连），与 240s 内部截止合并 */
	signal?: AbortSignal;
	onEvent?: (event: AgentEvent) => void;
	/** 传入则最终答复走真流式；收敛轮的整段答复由调用方收尾补发（见 finalStreamed 返回位） */
	onDelta?: (delta: string) => void;
}

export interface AgentResult {
	reply: string;
	toolTrace: ToolTraceEntry[];
	usageSum: UsageSum;
	/** 实际生成最终回复的模型（含工具轮提前收敛），供 SSE done 帧 usage.model 透出 */
	finalModel: string;
}

function emptyUsage(): UsageSum {
	return {
		prompt_tokens: 0,
		completion_tokens: 0,
		byModel: Object.create(null),
		usageComplete: true,
	};
}

function addUsage(sum: UsageSum, usage: UsageInfo | undefined, model: string): void {
	if (!usage) {
		sum.usageComplete = false;
		return;
	}
	if (!sum.byModel[model]) sum.byModel[model] = { prompt_tokens: 0, completion_tokens: 0 };
	const part = sum.byModel[model];
	part.prompt_tokens += usage.prompt_tokens;
	part.completion_tokens += usage.completion_tokens;
	sum.prompt_tokens += usage.prompt_tokens;
	sum.completion_tokens += usage.completion_tokens;
}

function argsBrief(args: Record<string, unknown>): string {
	const text = JSON.stringify(args);
	return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

/** CP3：从消息列中提取最后一条用户消息文本 */
function lastUserMessage(messages: AgentChatMessage[]): string {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		if (messages[i].role === 'user' && typeof messages[i].content === 'string') {
			return messages[i].content as string;
		}
	}
	return '';
}

/** CP3：检测用户消息是否命中记忆写入意图 */
function hasMemoryWriteIntent(messages: AgentChatMessage[]): boolean {
	const text = lastUserMessage(messages);
	return text !== '' && MEMORY_INTENT_RE.test(text);
}

/** CP3：检测本轮是否有成功的 write_memory 工具调用 */
function hasSuccessfulWriteMemory(toolTrace: ToolTraceEntry[]): boolean {
	return toolTrace.some((t) => t.name === 'write_memory' && t.ok);
}

/**
 * Agent 主循环。正常收敛或降级收尾都返回 AgentResult；
 * 仅当降级收尾也失败时才向上抛既有 AiError 语义（拒钥/上游错/超时，零新增错误码）。
 */
export async function runAgent(deps: AgentRunDeps): Promise<AgentResult> {
	const toolTrace: ToolTraceEntry[] = [];
	const usageSum = emptyUsage();
	// 实际回复模型：每次生成回复时更新，补偿轮不覆盖——透出到 done 帧 usage.model
	let finalModel = deps.model ?? getDefaultTextModel();
	// 显式选模全程沿用；未选模时工具轮与最终直答各用自己的默认模型。
	const modelOpts = { ...(deps.model ? { model: deps.model } : {}) };

	// AI_AGENT=off 逃生门：单轮无工具陪聊
	if (flagOff('AI_AGENT')) {
		let reply: string;
		if (deps.onDelta) {
			const outcome = await chatStream(
				deps.apiKey,
				deps.messages,
				{ ...modelOpts, signal: deps.signal },
				deps.onDelta,
			);
			addUsage(usageSum, outcome.usage, outcome.model);
			finalModel = outcome.model;
			reply = outcome.content;
		} else {
			const outcome = await chatPlain(deps.apiKey, deps.messages, {
				...modelOpts,
				signal: deps.signal,
			});
			addUsage(usageSum, outcome.usage, outcome.model);
			finalModel = outcome.model;
			reply = outcome.content;
		}
		if (reply === '') reply = EMPTY_REPLY_FALLBACK;
		return { reply, toolTrace, usageSum, finalModel };
	}

	// 整轮截止：内部 200s 与外接信号（含路由层 265s 请求预算）合并（任一触发即中止）
	const deadline = AbortSignal.timeout(AGENT_DEADLINE_MS);
	const signal = deps.signal ? AbortSignal.any([deps.signal, deadline]) : deadline;
	// 工具轮和最终轮都遵循显式选模；未指定时由各调用函数选择默认模型。
	// 仅末轮直答 / 降级收尾用 finalCallOpts（用户选模或 getDefaultTextModel 兜底）。
	const toolCallOpts = { ...modelOpts, signal };
	const finalCallOpts = { ...modelOpts, signal };

	const memoryRepo = new MemoryRepo();
	const ctx = {
		userId: deps.userId,
		repo: deps.repo,
		apiKey: deps.apiKey,
		memoryRepo,
		writeBudget: new WriteBudget(WRITE_MEMORY_MAX_PER_TURN),
		...(deps.sessionId ? { sessionId: deps.sessionId } : {}),
		...(deps.model ? { model: deps.model } : {}),
	};
	const toolByName = new Map(AGENT_TOOLS.map((t) => [t.name, t]));
	const toolDefs = buildToolDefs();
	const messages: AgentChatMessage[] = [...deps.messages];
	const activeSkills: string[] = [];

	// 瞬态注入外部 MCP 降级通知（绝不持久化到 chat_messages）
	const degradedMcp = getMcpDegradedStatus();
	if (degradedMcp.length > 0) {
		messages.push({
			role: 'system',
			content: `【外部 MCP 状态提示】以下外部服务暂时不可用：${degradedMcp.map((s) => s.name).join('、')}，请勿编造其数据。`,
		});
	}

	let reply = '';
	let finalStreamed = false;

	/**
	 * 降级收尾：已获工具结果 + 历史做一次无工具 chatPlain。
	 * C5：降级路径必须带请求预算信号（此前故意丢弃是缺陷——预算耗尽后降级调用会一路挂到平台 300s 硬切）；
	 * 叠加 chatPlain 自带的 20s 短超时，预算 / deadline signal 先到则立即中止。
	 */
	const degrade = async (original: unknown): Promise<AgentResult> => {
		try {
			const outcome = await chatPlain(deps.apiKey, messages, finalCallOpts);
			addUsage(usageSum, outcome.usage, outcome.model);
			finalModel = outcome.model;
			const body = outcome.content !== '' ? outcome.content : EMPTY_REPLY_FALLBACK;
			reply = `${DEGRADE_NOTE}\n${body}`;
			if (deps.onDelta) deps.onDelta(reply);
			return { reply, toolTrace, usageSum, finalModel };
		} catch {
			throw original;
		}
	};

	const maxToolCallsPerTurn = getQuotaLimits().maxToolCallsPerTurn;
	for (let round = 1; round <= MAX_AGENT_ROUNDS; round += 1) {
		// 末轮或达到单回合工具调用总次数硬上限：强制不带 tools 直答（有 onDelta 走真流式）
		if (round === MAX_AGENT_ROUNDS || toolTrace.length >= maxToolCallsPerTurn) {
			try {
				if (deps.onDelta) {
					const outcome = await chatStream(
						deps.apiKey,
						messages,
						finalCallOpts,
						deps.onDelta,
					);
					addUsage(usageSum, outcome.usage, outcome.model);
					finalModel = outcome.model;
					reply = outcome.content;
					finalStreamed = true;
				} else {
					const outcome = await chatPlain(deps.apiKey, messages, finalCallOpts);
					addUsage(usageSum, outcome.usage, outcome.model);
					finalModel = outcome.model;
					reply = outcome.content;
				}
			} catch (err) {
				return degrade(err);
			}
			break;
		}

		let outcome: ChatToolsOutcome;
		try {
			outcome = await chatTools(deps.apiKey, messages, toolDefs, toolCallOpts);
		} catch (err) {
			return degrade(err);
		}
		addUsage(usageSum, outcome.usage, outcome.model);
		finalModel = outcome.model;

		// 无工具调用 → 收敛
		if (outcome.toolCalls.length === 0) {
			reply = outcome.content;
			break;
		}

		// assistant 工具调用消息回传（arguments 原样序列化回字符串）
		messages.push({
			role: 'assistant',
			content: outcome.content !== '' ? outcome.content : null,
			tool_calls: outcome.toolCalls.map((tc) => ({
				id: tc.id,
				type: 'function',
				function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
			})),
		});

		// Adjacent reads may run concurrently; writes execute in model-call order.
		const remainingBudget = Math.max(0, maxToolCallsPerTurn - toolTrace.length);
		const callsToExecute = outcome.toolCalls.slice(0, remainingBudget);
		const overflowCalls = outcome.toolCalls.slice(remainingBudget);
		const executed = await executeWithEffectPolicy(
			callsToExecute,
			(tc) => {
				if (tc.name === 'call_external_mcp') {
					const srv =
						typeof tc.arguments.server === 'string' ? tc.arguments.server.trim() : '';
					const tn =
						typeof tc.arguments.tool_name === 'string'
							? tc.arguments.tool_name.trim()
							: '';
					return isExternalMcpToolReadOnly(srv, tn) ? 'read' : 'write';
				}
				return toolByName.get(tc.name)?.effect ?? 'read';
			},
			async (tc) => {
				deps.onEvent?.({
					type: 'tool_start',
					name: tc.name,
					brief: argsBrief(tc.arguments),
				});
				let output: ToolRunResult;
				try {
					const tool = toolByName.get(tc.name);
					if (!tool) {
						output = { ok: false, error: `未知工具：${tc.name}（白名单外，别调了）` };
					} else {
						output = await tool.run(tc.arguments, {
							...ctx,
							turnId: deps.turnId,
							toolCallId: tc.id,
						});
					}
				} catch (err) {
					if ((err as { code?: string })?.code === 'TURN_OUTCOME_UNKNOWN') throw err;
					output = {
						ok: false,
						error: `执行出错：${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`,
					};
				}
				const ok = output.ok !== false;
				if (tc.name === 'activate_skill' && ok) {
					const skillId = (output.skill as { id?: string } | undefined)?.id;
					if (skillId && !activeSkills.includes(skillId)) activeSkills.push(skillId);
				}
				recordAiSignal(ok ? 'tool_ok' : 'tool_fail');
				const brief = output.summary ?? (ok ? '办妥' : '没办成');
				toolTrace.push({ name: tc.name, args: tc.arguments, ok, brief });
				deps.onEvent?.({ type: 'tool_result', name: tc.name, brief });
				return { toolCall: tc, output };
			},
		);
		for (const { toolCall, output } of executed) {
			messages.push({
				role: 'tool',
				tool_call_id: toolCall.id,
				name: toolCall.name,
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
	}

	// ─── CP3 后置补偿机制 ───────────────────────────────────────────────────────────
	// 条件：① 用户消息命中记忆写入意图；② 本轮无成功的 write_memory 调用；③ 写预算未耗尽；④ 未超单回合上限；⑤ 信号未中止
	// 动作：强制追加一轮受限工具轮（仅暴露 write_memory），用强化指令要求模型立即落库该记忆。
	// bounded：最多 1 轮补偿，仍尊重 writeBudget（≤2 次/轮、≤500 字/条、embed、content_hash 去重）。
	if (
		hasMemoryWriteIntent(deps.messages) &&
		!hasSuccessfulWriteMemory(toolTrace) &&
		ctx.writeBudget.used < ctx.writeBudget.max &&
		toolTrace.length < maxToolCallsPerTurn &&
		!signal.aborted
	) {
		try {
			const userMsg = lastUserMessage(deps.messages);
			// 仅暴露 write_memory 工具（受限工具轮）
			const writeMemoryDef: ChatToolDef[] = [
				{
					type: 'function',
					function: {
						name: 'write_memory',
						description:
							'把值得长期记住的信息写入主人的记忆库（≤500 字）。kind 取 fact|preference|observation|recap。',
						parameters: {
							type: 'object',
							properties: {
								kind: {
									type: 'string',
									enum: ['fact', 'preference', 'observation', 'recap'],
									description:
										'fact=事实、preference=偏好、observation=观察、recap=阶段回顾',
								},
								content: {
									type: 'string',
									description: '记忆内容（非空，≤500 字）',
								},
							},
							required: ['kind', 'content'],
							additionalProperties: false,
						},
					},
				},
			];
			const compensationMessages: AgentChatMessage[] = [
				{ role: 'system', content: COMPENSATION_SYSTEM },
				{ role: 'user', content: userMsg },
			];
			const compOutcome = await chatTools(
				deps.apiKey,
				compensationMessages,
				writeMemoryDef,
				toolCallOpts,
			);
			addUsage(usageSum, compOutcome.usage, compOutcome.model);

			// 执行补偿轮返回的 write_memory 调用
			const cp3Remaining = Math.max(0, maxToolCallsPerTurn - toolTrace.length);
			if (compOutcome.toolCalls.length > 0 && cp3Remaining > 0) {
				const writeMemoryTool = toolByName.get('write_memory')!;
				const compExecuted = await executeWithEffectPolicy(
					compOutcome.toolCalls
						.filter((tc) => tc.name === 'write_memory')
						.slice(0, cp3Remaining),
					() => 'write',
					async (tc) => {
						deps.onEvent?.({
							type: 'tool_start',
							name: tc.name,
							brief: argsBrief(tc.arguments),
						});
						let output: ToolRunResult;
						try {
							output = await writeMemoryTool.run(tc.arguments, {
								...ctx,
								turnId: deps.turnId,
								toolCallId: tc.id,
							});
						} catch (err) {
							if ((err as { code?: string })?.code === 'TURN_OUTCOME_UNKNOWN')
								throw err;
							output = {
								ok: false,
								error: `执行出错：${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`,
							};
						}
						const ok = output.ok !== false;
						const brief = output.summary ?? (ok ? '办妥' : '没办成');
						toolTrace.push({ name: tc.name, args: tc.arguments, ok, brief });
						deps.onEvent?.({ type: 'tool_result', name: tc.name, brief });
						return { toolCall: tc, output };
					},
				);
				// 补偿轮的工具结果不喂回模型（不需要再生成回复，主回复已在上方完成）
				void compExecuted;
			}
		} catch (err) {
			if ((err as { code?: string })?.code === 'TURN_OUTCOME_UNKNOWN') throw err;
			// 补偿轮本身失败（超时/网络等）：静默——不影响已生成的回复，不向前端抛新错误
		}
	}
	// ─── CP3 后置补偿结束 ───────────────────────────────────────────────────────────

	if (reply === '') reply = EMPTY_REPLY_FALLBACK;
	// 收敛轮/降级外的非流式整段答复：以单帧补发，保证 SSE 侧总能收到 data 帧
	if (deps.onDelta && !finalStreamed) deps.onDelta(reply);
	return { reply, toolTrace, usageSum, finalModel };
}
