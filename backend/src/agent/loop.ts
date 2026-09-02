/**
 * 四期阶段 3：Agent 工具循环（Harness 核心）。
 * - while 上限 4 轮：chatTools → 有 toolCalls 就 Promise.all 并行执行（单工具 try/catch，
 *   错误序列化为 tool 结果喂回一次）→ 无 toolCalls 收敛返回；末轮（第 4 轮）强制不带 tools 直答。
 * - 整轮 AbortSignal 截止 200s（叠加路由层 265s 请求预算，平台 300s 留余量）；超时/异常降级：用已获得的工具结果 + 历史
 *   做一次无工具 chatPlain 收尾，附梗式说明，绝不向前端抛新错误语义。
 * - AI_AGENT=off 逃生门：直接单轮 chatPlain（普通陪聊，无工具）。
 * - onEvent 供 SSE 工具进度帧；onDelta 存在时最终答复走 chatStream 真流式（未流式的收敛答复
 *   由路由层以整帧补发）。
 */
import {
	chatPlain,
	chatStream,
	chatTools,
	getDefaultTextModel,
	type AgentChatMessage,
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

/** 循环轮数上限（前 3 轮可带工具，第 4 轮强制直答收尾） */
export const MAX_AGENT_ROUNDS = 4;

/** 整轮截止 200 秒（C5：从 240s 下调，叠加路由层 REQUEST_BUDGET_MS=265s 请求预算，双保险卡在 Vercel 300s 内） */
export const AGENT_DEADLINE_MS = 200_000;

/** 降级收尾的梗式说明（拼在兜底答复前） */
const DEGRADE_NOTE = '（军师掐指一算：刚才掐算太久差点超时，这段是拿手头已有情报补的收尾，凑合看。）';

/** 收敛轮模型没吐字时的兜底文案 */
const EMPTY_REPLY_FALLBACK = '军师一时语塞，没憋出话来——主人再给点线索？';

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

export interface UsageSum {
	prompt_tokens: number;
	completion_tokens: number;
}

export interface AgentRunDeps {
	apiKey: string;
	userId: string;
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
	/** C6：末轮直答/降级真实使用的模型（用户选模优先，否则 getDefaultTextModel），供 SSE done 帧 usage.model 透出 */
	finalModel: string;
}

function emptyUsage(): UsageSum {
	return { prompt_tokens: 0, completion_tokens: 0 };
}

function addUsage(sum: UsageSum, usage: UsageInfo | undefined): void {
	if (!usage) return;
	sum.prompt_tokens += usage.prompt_tokens;
	sum.completion_tokens += usage.completion_tokens;
}

function argsBrief(args: Record<string, unknown>): string {
	const text = JSON.stringify(args);
	return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

/**
 * Agent 主循环。正常收敛或降级收尾都返回 AgentResult；
 * 仅当降级收尾也失败时才向上抛既有 AiError 语义（拒钥/上游错/超时，零新增错误码）。
 */
export async function runAgent(deps: AgentRunDeps): Promise<AgentResult> {
	const toolTrace: ToolTraceEntry[] = [];
	const usageSum = emptyUsage();
	// C6：末轮真实模型（用户选模优先，否则文本默认模型）——透出到 done 帧 usage.model
	const finalModel = deps.model ?? getDefaultTextModel();
	// 用户选模选项（仅末轮直答/降级用；中间工具轮不带，走 chatTools 内部默认 getAgentLoopModel 省成本）
	const modelOpts = { ...(deps.model ? { model: deps.model } : {}) };

	// AI_AGENT=off 逃生门：单轮无工具陪聊
	if (flagOff('AI_AGENT')) {
		let reply: string;
		if (deps.onDelta) {
			const outcome = await chatStream(deps.apiKey, deps.messages, modelOpts, deps.onDelta);
			addUsage(usageSum, outcome.usage);
			reply = outcome.content;
		} else {
			const outcome = await chatPlain(deps.apiKey, deps.messages, modelOpts);
			addUsage(usageSum, outcome.usage);
			reply = outcome.content;
		}
		if (reply === '') reply = EMPTY_REPLY_FALLBACK;
		return { reply, toolTrace, usageSum, finalModel };
	}

	// 整轮截止：内部 200s 与外接信号（含路由层 265s 请求预算）合并（任一触发即中止）
	const deadline = AbortSignal.timeout(AGENT_DEADLINE_MS);
	const signal = deps.signal ? AbortSignal.any([deps.signal, deadline]) : deadline;
	// C6：模型分档——中间工具轮用 toolCallOpts（不带 deps.model，chatTools 内部默认 getAgentLoopModel，省成本）；
	// 仅末轮直答 / 降级收尾用 finalCallOpts（用户选模或 getDefaultTextModel 兜底）。
	const toolCallOpts = { signal };
	const finalCallOpts = { ...modelOpts, signal };

	const memoryRepo = new MemoryRepo();
	const ctx = {
		userId: deps.userId,
		repo: deps.repo,
		apiKey: deps.apiKey,
		memoryRepo,
		writeBudget: { used: 0, max: WRITE_MEMORY_MAX_PER_TURN },
	};
	const toolByName = new Map(AGENT_TOOLS.map((t) => [t.name, t]));
	const toolDefs = buildToolDefs();
	const messages: AgentChatMessage[] = [...deps.messages];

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
			addUsage(usageSum, outcome.usage);
			const body = outcome.content !== '' ? outcome.content : EMPTY_REPLY_FALLBACK;
			reply = `${DEGRADE_NOTE}\n${body}`;
			if (deps.onDelta) deps.onDelta(reply);
			return { reply, toolTrace, usageSum, finalModel };
		} catch {
			throw original;
		}
	};

	for (let round = 1; round <= MAX_AGENT_ROUNDS; round += 1) {
		// 末轮强制不带 tools 直答（有 onDelta 走真流式）
		if (round === MAX_AGENT_ROUNDS) {
			try {
				if (deps.onDelta) {
					const outcome = await chatStream(deps.apiKey, messages, finalCallOpts, deps.onDelta);
					addUsage(usageSum, outcome.usage);
					reply = outcome.content;
					finalStreamed = true;
				} else {
					const outcome = await chatPlain(deps.apiKey, messages, finalCallOpts);
					addUsage(usageSum, outcome.usage);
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
		addUsage(usageSum, outcome.usage);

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

		// 并行执行所有工具（单工具 try/catch，错误序列化为 tool 结果喂回一次）；结果按调用序回插
		const executed = await Promise.all(
			outcome.toolCalls.map(async (tc) => {
				deps.onEvent?.({ type: 'tool_start', name: tc.name, brief: argsBrief(tc.arguments) });
				let output: ToolRunResult;
				try {
					const tool = toolByName.get(tc.name);
					if (!tool) {
						output = { ok: false, error: `未知工具：${tc.name}（白名单外，别调了）` };
					} else {
						output = await tool.run(tc.arguments, ctx);
					}
				} catch (err) {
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
			}),
		);
		for (const { toolCall, output } of executed) {
			messages.push({
				role: 'tool',
				tool_call_id: toolCall.id,
				name: toolCall.name,
				content: `${DATA_FENCE}${JSON.stringify(output)}`,
			});
		}
	}

	if (reply === '') reply = EMPTY_REPLY_FALLBACK;
	// 收敛轮/降级外的非流式整段答复：以单帧补发，保证 SSE 侧总能收到 data 帧
	if (deps.onDelta && !finalStreamed) deps.onDelta(reply);
	return { reply, toolTrace, usageSum, finalModel };
}
