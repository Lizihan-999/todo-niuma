import { buildAgentSystem } from "../agent/persona.js";
import {
	type AgentSkill,
	buildSkillCatalogPrompt,
	getSkillById,
	matchSkillByIntent,
} from "../agent/skills.js";
import type { AgentChatMessage } from "../ai/client.js";
import {
	CHITCHAT_TARGET_TOKENS,
	estimateTokens,
	fitConversationHistory,
	formatPartitionedConstraints,
	getContextBudgetTokens,
	PARTITION_LIMITS,
	trimToTokenBudget,
} from "../ai/context-budget.js";
import { hybridSearch } from "../ai/hybrid.js";
import { fetchRelevantContext } from "../ai/knowledge.js";
import { rankMemoriesBySalience } from "../ai/memory-engine.js";
import { routeAndRewriteQuery } from "../ai/rag-router.js";
import type { ChatRepo, ChatSession } from "../chat-repo.js";
import { flagOff } from "../flags.js";
import type { KbRepo } from "../kb-repo.js";
import { MemoryRepo } from "../memory-repo.js";

export const HISTORY_LIMIT = 40;
const MEMORY_TOP_K = 4;

/**
 * 从近轮原始历史记录中恢复近期激活的 Skill（兼容两路触发）：
 * 1. role='tool' 且严格满足 ok === true 的 activate_skill 工具轨迹；
 * 2. 近 N 个对话轮次（按 user 轮次计数，不被中间多步工具轨迹挤出窗口）中通过 matchSkillByIntent 命中的技能。
 */
export function extractRecentActivatedSkills(
	rawHistory: ReadonlyArray<{ role: string; content: string }>,
	maxConversationalTurns = 6,
): AgentSkill[] {
	const found: AgentSkill[] = [];
	const seen = new Set<string>();
	let userTurnsSeen = 0;
	let scannedRows = 0;

	for (let i = rawHistory.length - 1; i >= 0; i -= 1) {
		if (scannedRows >= 80) break;
		scannedRows += 1;
		const row = rawHistory[i];
		if (!row || typeof row.content !== "string") continue;

		if (row.role === "tool") {
			try {
				const parsed = JSON.parse(row.content) as {
					name?: unknown;
					ok?: unknown;
					args?: Record<string, unknown> | null;
				} | null;
				if (
					!parsed ||
					typeof parsed !== "object" ||
					parsed.name !== "activate_skill" ||
					parsed.ok !== true ||
					!parsed.args ||
					typeof parsed.args !== "object"
				) {
					continue;
				}
				const skillId =
					typeof parsed.args.skill_id === "string"
						? parsed.args.skill_id.trim()
						: "";
				if (!skillId || seen.has(skillId)) continue;
				const skill = getSkillById(skillId);
				if (skill) {
					seen.add(skillId);
					found.push(skill);
				}
			} catch {
				// Ignore malformed legacy tool row
			}
			continue;
		}

		if (row.role === "user") {
			userTurnsSeen += 1;
			if (userTurnsSeen > maxConversationalTurns) break;
			const intentSkill = matchSkillByIntent(row.content);
			if (intentSkill && !seen.has(intentSkill.id)) {
				seen.add(intentSkill.id);
				found.push(intentSkill);
			}
		}
	}
	return found;
}

export async function buildChatContext(input: {
	chatRepo: ChatRepo;
	kb: KbRepo;
	apiKey: string;
	userId: string;
	userName: string;
	message: string;
	session: ChatSession;
}): Promise<AgentChatMessage[]> {
	const memoryRepo = new MemoryRepo();
	const rawHistory = await input.chatRepo.listMessages(input.session.id, {
		limit: HISTORY_LIMIT,
	});
	const nonToolRaw = rawHistory.filter((row) => row.role !== "tool");
	const latest = nonToolRaw[nonToolRaw.length - 1];
	const history =
		latest && latest.role === "user" && latest.content === input.message
			? rawHistory
			: [
					...rawHistory,
					{
						id: "pending-user-turn",
						sessionId: input.session.id,
						role: "user" as const,
						content: input.message,
						createdAt: new Date().toISOString(),
					},
				];
	const adaptiveEnabled = process.env.AI_ADAPTIVE_CONTEXT !== "off";

	if (!adaptiveEnabled) {
		const [memoryHits, recentMemories, kbContext] = await Promise.all([
			hybridSearch(
				"memory",
				{ apiKey: input.apiKey, userId: input.userId, query: input.message },
				MEMORY_TOP_K,
			).catch(() => []),
			memoryRepo.list(input.userId, { limit: 12 }).catch(() => []),
			fetchRelevantContext(input.kb, input.apiKey, input.userId, input.message),
		]);
		const merged = new Map(recentMemories.map((m) => [m.content, m]));
		for (const hit of memoryHits) {
			if (!merged.has(hit.content)) {
				merged.set(hit.content, {
					id: hit.content,
					kind: "observation",
					content: hit.content,
					confidence: 0.85,
					createdAt: new Date().toISOString(),
				});
			}
		}
		const rankedMemories = rankMemoriesBySalience(
			[...merged.values()],
			memoryHits.map((h) => h.content),
		).slice(0, MEMORY_TOP_K);
		const memoryContext = rankedMemories
			.map((m) => `- [${m.kind}] ${m.content}`)
			.join("\n");

		let skillsContext = "";
		if (!flagOff("AI_SKILLS")) {
			const matched = matchSkillByIntent(input.message);
			const retained = extractRecentActivatedSkills(rawHistory);
			const activeSops = [
				...(matched ? [matched] : []),
				...retained.filter((s) => s.id !== matched?.id).slice(0, 1),
			].map((s) => s.sopPrompt);
			skillsContext =
				activeSops.length > 0
					? `${buildSkillCatalogPrompt({ includeExtended: true })}\n\n${activeSops.join("\n\n")}`
					: buildSkillCatalogPrompt({ includeExtended: true });
		}

		const messages: AgentChatMessage[] = [
			{
				role: "system",
				content: buildAgentSystem({
					userName: input.userName,
					skillsContext: skillsContext || undefined,
					kbContext: kbContext || undefined,
					memoryContext: memoryContext || undefined,
				}),
			},
		];
		if (input.session.summary) {
			messages.push({
				role: "system",
				content: `【前情提要】${input.session.summary}`,
			});
		}
		for (const row of history) {
			if (row.role !== "tool")
				messages.push({ role: row.role, content: row.content });
		}
		return messages;
	}

	// Adaptive Context Architecture (P0/P1/P2/P4)
	const rewritten = routeAndRewriteQuery(input.message, { mode: "chat" });
	const budgetTokens = getContextBudgetTokens();

	const recentActivatedSkills = flagOff("AI_SKILLS")
		? []
		: extractRecentActivatedSkills(rawHistory);

	// 闲聊 / 纯单步 CRUD 短路：仅当近轮不存在尚未闭环的已激活多步 Skill 时才跳过技能段；纯 CRUD 仍加载受治理有效约束与偏好
	if (rewritten.shouldSkipSkills && recentActivatedSkills.length === 0) {
		let memoryContext = "";
		if (rewritten.intent === "skip_pure_crud") {
			const governed = await memoryRepo
				.listActiveGoverned(input.userId, 50)
				.catch(() => []);
			const activeItems = governed.map((m) => ({
				id: m.id,
				kind: m.kind,
				content: m.content,
				priority: m.priority,
				source: m.source,
				createdAt: m.createdAt,
			}));
			if (activeItems.length > 0) {
				memoryContext = formatPartitionedConstraints(
					activeItems,
					Math.min(250, PARTITION_LIMITS.P2_MAX),
				).text;
			}
		}
		const systemPrompt = buildAgentSystem({
			userName: input.userName,
			memoryContext: memoryContext || undefined,
		});
		const messages: AgentChatMessage[] = [
			{ role: "system", content: systemPrompt },
		];
		const systemCost = estimateTokens(systemPrompt);
		const remaining = Math.max(0, CHITCHAT_TARGET_TOKENS - systemCost - 16);
		const summaryText = input.session.summary
			? `【前情提要】（若与【硬约束】或【当前待办】冲突，以【硬约束】和【当前待办】为准）${trimToTokenBudget(input.session.summary, Math.min(100, Math.floor(remaining / 2)))}`
			: "";
		let used = systemCost;
		if (
			summaryText &&
			used + estimateTokens(summaryText) <= CHITCHAT_TARGET_TOKENS - 24
		) {
			messages.push({ role: "system", content: summaryText });
			used += estimateTokens(summaryText);
		}
		const nonToolHistory = history.filter((row) => row.role !== "tool");
		const fitted = fitConversationHistory(
			nonToolHistory,
			Math.max(40, CHITCHAT_TARGET_TOKENS - used),
		);
		for (const row of fitted) {
			messages.push({ role: row.role, content: row.content });
		}
		return messages;
	}

	const [governedMemories, memoryHits, kbContextRaw] = await Promise.all([
		memoryRepo.listActiveGoverned(input.userId, 50).catch(() => []),
		rewritten.shouldRetrieveMemory
			? hybridSearch(
					"memory",
					{
						apiKey: input.apiKey,
						userId: input.userId,
						query: input.message,
						mode: "chat",
					},
					MEMORY_TOP_K,
				).catch(() => [])
			: Promise.resolve([]),
		rewritten.shouldRetrieveKb
			? fetchRelevantContext(
					input.kb,
					input.apiKey,
					input.userId,
					input.message,
					{
						mode: "chat",
					},
				)
			: Promise.resolve(""),
	]);

	// P2: 硬约束与有效偏好（确定性过滤 + 溢出排序）
	const byContent = new Map(
		governedMemories.map((m) => [
			m.content,
			{
				id: m.id,
				kind: m.kind,
				content: m.content,
				priority: m.priority,
				source: m.source,
				createdAt: m.createdAt,
			},
		]),
	);
	for (const hit of memoryHits) {
		if (!byContent.has(hit.content)) {
			byContent.set(hit.content, {
				id: hit.content,
				kind: "observation",
				content: hit.content,
				priority: "normal",
				source: "agent",
				createdAt: new Date().toISOString(),
			});
		}
	}
	const p2 = formatPartitionedConstraints(
		[...byContent.values()],
		PARTITION_LIMITS.P2_MAX,
	);

	// P0: PERSONA（永不截断）+ 技能目录/命中及跨轮保持 SOP（超 P0_MAX 时仅裁剪技能段）
	let skillsContext = "";
	if (!flagOff("AI_SKILLS")) {
		const matched = matchSkillByIntent(input.message);
		const activeSops = [
			...(matched ? [matched] : []),
			...recentActivatedSkills.filter((s) => s.id !== matched?.id).slice(0, 1),
		].map((s) => s.sopPrompt);
		const catalog = buildSkillCatalogPrompt({ includeExtended: true });
		const rawSkills =
			activeSops.length > 0
				? `${catalog}\n\n${activeSops.join("\n\n")}`
				: catalog;
		const personaBaseTokens = estimateTokens(
			buildAgentSystem({ userName: input.userName }),
		);
		const skillsBudget = Math.max(
			activeSops.length > 0 ? 520 : 120,
			PARTITION_LIMITS.P0_MAX - personaBaseTokens,
		);
		skillsContext = trimToTokenBudget(rawSkills, skillsBudget);
	}

	// P4: 按需 KB 上下文（保留原始 rawQuery 摘要窗口）
	const kbContext = trimToTokenBudget(kbContextRaw, PARTITION_LIMITS.P4_MAX);

	const systemContent = buildAgentSystem({
		userName: input.userName,
		skillsContext: skillsContext || undefined,
		kbContext: kbContext || undefined,
		memoryContext: p2.text || undefined,
	});
	const messages: AgentChatMessage[] = [
		{ role: "system", content: systemContent },
	];

	// P1: session.summary 带冲突优先级声明
	let usedTokens = estimateTokens(systemContent);
	if (input.session.summary) {
		const summaryHeader =
			"【前情提要】（若【前情提要】与【硬约束】或【当前待办】冲突，以【硬约束】和【当前待办】为准）\n";
		const trimmedSummary = trimToTokenBudget(
			input.session.summary,
			Math.max(60, PARTITION_LIMITS.P1_MAX - estimateTokens(summaryHeader)),
		);
		const summaryMsg = `${summaryHeader}${trimmedSummary}`;
		messages.push({ role: "system", content: summaryMsg });
		usedTokens += estimateTokens(summaryMsg);
	}

	// 对话窗口占满剩余预算（优先保留最新轮次）
	const nonToolHistory = history.filter((row) => row.role !== "tool");
	const remainingTokens = Math.max(200, budgetTokens - usedTokens);
	const fittedHistory = fitConversationHistory(nonToolHistory, remainingTokens);
	for (const row of fittedHistory) {
		messages.push({ role: row.role, content: row.content });
	}
	return messages;
}
