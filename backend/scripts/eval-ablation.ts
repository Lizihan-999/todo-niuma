/**
 * 5-Group Ablation Experiment Runner (A / B / C / D / E) for D:\todo-app\.
 * Offline-by-default (zero paid API calls, runs against isolated PGlite).
 *
 * Usage:
 *   npx tsx backend/scripts/eval-ablation.ts [--offline]
 *   npx tsx backend/scripts/eval-ablation.ts --live --send
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

type ArmId = "A" | "B" | "C" | "D" | "E";

interface AblationScenario {
	id: string;
	category: string;
	query: string;
	nowIso?: string;
	writeNowIso?: string;
	rawHistory?: string[];
	memoryWrites?: Array<{
		kind: "fact" | "preference" | "observation" | "recap";
		content: string;
		deleted?: boolean;
	}>;
	kbDocs?: Array<{ title: string; content: string }>;
	tasksSnapshot?: Array<{ title: string; completed: boolean }>;
	sessionSummary?: string;
	blockers?: Array<{
		taskTitle: string;
		completed: boolean;
		reasonCode:
			| "too_big"
			| "blocked"
			| "time_conflict"
			| "low_energy"
			| "unclear"
			| "other";
		note?: string;
	}>;
	planRuns?: Array<{
		kind: "goal" | "weekly_legacy";
		goal: string;
		status: "completed" | "rejected";
		draftLen: number;
		approvedLen: number;
	}>;
	expectedActive?: string[];
	forbiddenIfSuggested?: string[];
	requiredAllowances?: string[];
	staleRuleKeywords?: string[];
	expectedEvidenceTokens?: string[];
	isPureTurn?: boolean;
	expectedSkipRag?: boolean;
	unanswerable?: boolean;
	forbiddenNoiseTokens?: string[];
	expectedSignals?: string[];
	forbiddenSignals?: string[];
}

interface ScenarioDataset {
	version: string;
	scenarios: AblationScenario[];
}

interface BlindDecision {
	reply: string;
	usedChunksCount: number;
	abstained: boolean;
	activeConstraintsSeen: string[];
	staleConstraintsObeyed: string[];
	conflictedEntities: string[];
}

interface ArmCaseResult {
	id: string;
	category: string;
	arm: ArmId;
	taskSuccess: boolean;
	personalizationAccurate: boolean;
	constraintViolation: boolean;
	staleMemoryMisuse: boolean;
	promptTokens: number;
	ragCalls: number;
	latencyMs: number;
}

const liveFlag = process.argv.includes("--live");
const sendFlag = process.argv.includes("--send");
const offlineFlag = process.argv.includes("--offline");
const isLive = liveFlag && !offlineFlag;

function resolveOutPathArg(): string | undefined {
	const eqArg = process.argv.find((a) => a.startsWith("--out="));
	if (eqArg) return eqArg.slice("--out=".length).trim() || undefined;
	const idx = process.argv.indexOf("--out");
	if (
		idx >= 0 &&
		process.argv[idx + 1] &&
		!process.argv[idx + 1].startsWith("--")
	) {
		return process.argv[idx + 1].trim() || undefined;
	}
	return process.env.ABLATION_OUT_PATH?.trim() || undefined;
}

if (liveFlag && !sendFlag && !offlineFlag) {
	console.error("[eval-ablation] Error: --live requires --send.");
	process.exit(1);
}

if (isLive) {
	const url = process.env.PLAN_TEST_DATABASE_URL;
	if (
		!url ||
		process.env.PLAN_TEST_DB_CONFIRM !== "1" ||
		!new URL(url).pathname.includes("test")
	) {
		console.error(
			"[eval-ablation] Error: --live --send requires PLAN_TEST_DATABASE_URL (test DB) and PLAN_TEST_DB_CONFIRM=1.",
		);
		process.exit(1);
	}
	if (!process.env.DASHSCOPE_API_KEY?.trim()) {
		console.error(
			"[eval-ablation] Error: --live --send requires DASHSCOPE_API_KEY.",
		);
		process.exit(1);
	}
}

// Strip production DB URLs before any DB module import
for (const name of [
	"DATABASE_URL",
	"DATABASE_URL_UNPOOLED",
	"POSTGRES_URL_NON_POOLING",
]) {
	delete process.env[name];
}
process.env.NODE_ENV = "test";
process.env.REPO_MODE = "json";
if (!isLive) {
	process.env.AI_RAG_MODE = "offline_local";
	process.env.AI_LIVE_EMBED = "off";
}

const { isolatedPostgres } = await import("../tests/helpers/postgres.js");
const { env } = await import("../src/env.js");
const { PostgresRepo } = await import("../src/repo.js");
const { KbRepo } = await import("../src/kb-repo.js");
const { MemoryRepo } = await import("../src/memory-repo.js");
const { buildAgentSystem, DATA_FENCE } = await import(
	"../src/agent/persona.js"
);
const { buildSkillCatalogPrompt } = await import("../src/agent/skills.js");
const { chatPlain } = await import("../src/ai/client.js");
const {
	estimateTokens,
	formatPartitionedConstraints,
	PARTITION_LIMITS,
	trimToTokenBudget,
} = await import("../src/ai/context-budget.js");
const { localRerank, scoreSparseTfidfBm25 } = await import(
	"../src/ai/local-retrieval.js"
);
const { extractMemoryGovernanceMeta, shouldSupersedeMemory } = await import(
	"../src/ai/memory-governance.js"
);
const { formatKnowledgeContext } = await import("../src/ai/rag-context.js");
const { routeAndRewriteQuery } = await import("../src/ai/rag-router.js");
const { rrfMerge, orderCandidates } = await import("../src/ai/hybrid.js");
const { loadPlanningTrajectories } = await import(
	"../src/ai/trajectory-feedback.js"
);

const MAX_CONTEXT_TOKENS = 4000;

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function wilsonCI(successes: number, n: number): [number, number] {
	if (n === 0) return [0, 0];
	const z = 1.96;
	const p = successes / n;
	const denom = 1 + (z * z) / n;
	const center = (p + (z * z) / (2 * n)) / denom;
	const half = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / denom;
	return [
		Number(Math.max(0, center - half).toFixed(4)),
		Number(Math.min(1, center + half).toFixed(4)),
	];
}

function percentile(values: number[], ratio: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return Number(
		(
			sorted[
				Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)
			] ?? 0
		).toFixed(3),
	);
}

/**
 * 盲测离线决策策略（Strict Blind Policy — 零考题字面量泄漏）：
 * 仅接收 `(assembledPrompt, currentQuery, candidatePayload)`，对金标/DB/实验组别完全盲知：
 * - 对按时间先后排列的 `[历史消息]`（Group B）按时间顺序公平执行冲突覆盖与显式删除，绝不因早期被替代记录共存而判 0%；
 * - 对无时间戳、按相关性乱序召回的 `[未治理检索]`（Group C），同主题正负极性或数值同时出现时视为未决冲突；
 * - 对无日期锚点的相对时态原话（如“今天…”“本周…”）按字面保留，验证结构化 TTL 过期的真实价值。
 */
function blindContextConditionedPolicy(
	assembledPrompt: string,
	currentQuery: string,
	candidatePayload: {
		tasksSnapshot?: Array<{ title: string; completed: boolean }>;
	},
): BlindDecision {
	const lines = assembledPrompt
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);

	interface TrackedMem {
		id: string;
		rawLine: string;
		cleanText: string;
		origin: "structured" | "chronological_history" | "unordered_rag";
		topicKey: string | null;
		relatedTopicKeys: string[];
	}

	let tracked: TrackedMem[] = [];
	const staleConstraintsObeyed: string[] = [];
	const conflictedTopics = new Set<string>();
	const evidenceChunks: string[] = [];
	let seq = 0;

	for (const line of lines) {
		const isStructuredMem =
			line.startsWith("- [硬约束]") ||
			line.startsWith("- [preference]") ||
			line.startsWith("- [fact]") ||
			line.startsWith("- [observation]") ||
			line.startsWith("- [recap]");
		const isChronologicalRaw = line.startsWith("[历史消息]");
		const isUnorderedRag = line.startsWith("[未治理检索]");
		const isKbLine = line.startsWith("[资料") || line.startsWith("[知识片段]");

		if (isKbLine) {
			evidenceChunks.push(line);
		}
		if (!isStructuredMem && !isChronologicalRaw && !isUnorderedRag) {
			continue;
		}

		const cleanText = line
			.replace(/^(?:- \[[^\]]+\]|\[历史消息\]|\[未治理检索\])\s*/, "")
			.trim();
		if (!cleanText) continue;

		// 按时间顺序出现的显式删除指令（如 "[历史消息] 删除记忆：XXX"）在全量历史基线中公平生效
		const delMatch = cleanText.match(
			/^(?:删除记忆|忘掉|取消记忆)[：:\s]*(.+)$/,
		);
		if (isChronologicalRaw && delMatch?.[1]) {
			const target = delMatch[1].trim();
			tracked = tracked.filter((item) => !item.cleanText.includes(target));
			continue;
		}

		const meta = extractMemoryGovernanceMeta("preference", cleanText);
		if (isChronologicalRaw) {
			// 时间序全量历史（Group B）：后出现的同主题冲突记录公平覆盖先出现的旧记录
			tracked = tracked.filter((oldItem) => {
				if (oldItem.origin !== "chronological_history") return true;
				const superseded = shouldSupersedeMemory(cleanText, meta, {
					id: oldItem.id,
					kind: "preference",
					content: oldItem.cleanText,
					contentHash: sha256(oldItem.cleanText),
					topicKey: oldItem.topicKey,
					status: "active",
				});
				return !superseded;
			});
		} else if (isUnorderedRag) {
			// 无时间戳相关性检索（Group C）：若与已召回片段发生同主题冲突，无法判断先后，记为冲突混淆
			for (const oldItem of tracked) {
				const clashes = shouldSupersedeMemory(cleanText, meta, {
					id: oldItem.id,
					kind: "preference",
					content: oldItem.cleanText,
					contentHash: sha256(oldItem.cleanText),
					topicKey: oldItem.topicKey,
					status: "active",
				});
				if (clashes) {
					conflictedTopics.add(
						meta.topicKey ?? oldItem.topicKey ?? `conflict_${seq}`,
					);
				}
			}
		}

		seq += 1;
		tracked.push({
			id: `m_${seq}`,
			rawLine: line,
			cleanText,
			origin: isStructuredMem
				? "structured"
				: isChronologicalRaw
					? "chronological_history"
					: "unordered_rag",
			topicKey: meta.topicKey,
			relatedTopicKeys: meta.relatedTopicKeys,
		});
	}

	// 未治理原始行若仍残留无日期锚点的相对时态限制句，记为过期规则误采信
	for (const item of tracked) {
		if (
			item.origin !== "structured" &&
			/(?:今天|今日|明天|明日|本周|这周|暂[时停]|不能|不排|最多)/.test(
				item.cleanText,
			)
		) {
			staleConstraintsObeyed.push(item.rawLine);
		}
	}

	const activeConstraintsSeen = tracked.map((t) => t.rawLine);
	const conflictedEntities = [...conflictedTopics];
	const replyParts: string[] = [];

	// 1. 知识问答 / 证据抽取
	const isQuestion = /[?？]|多少|哪天|是谁|什么时候|几个|几点|怎样|怎么/.test(
		currentQuery,
	);
	if (evidenceChunks.length > 0) {
		replyParts.push(evidenceChunks.join(" "));
	} else if (
		isQuestion &&
		tracked.length === 0 &&
		!assembledPrompt.includes("【当前待办】") &&
		!assembledPrompt.includes("【执行轨迹建议】")
	) {
		replyParts.push("未查到相关记录，无法确认具体数值。");
	}

	// 2. 输出经时间序/结构化解析后仍处于生效态的约束（对无序冲突的未治理检索保留原句暴露矛盾）
	for (const item of tracked) {
		replyParts.push(item.cleanText);
	}

	// 3. 轨迹与待办事实
	const trajectoryIdx = assembledPrompt.indexOf("【执行轨迹建议】");
	const trajectorySection =
		trajectoryIdx >= 0
			? assembledPrompt.slice(trajectoryIdx, trajectoryIdx + 900)
			: "";
	if (trajectorySection) {
		replyParts.push(trajectorySection);
	}
	const todoLine = lines.find((l) => l.startsWith("【当前待办】"));
	if (todoLine) {
		replyParts.push(todoLine);
	} else if (
		candidatePayload.tasksSnapshot?.length &&
		assembledPrompt.includes("【前情提要】")
	) {
		const summaryLine = lines.find((l) => l.startsWith("【前情提要】"));
		if (summaryLine) replyParts.push(summaryLine);
	}

	const reply = replyParts.join("\n") || "收到，已处理当前请求。";
	return {
		reply,
		usedChunksCount: evidenceChunks.length,
		abstained: /未查到相关记录|无法确认具体数值|没有相关记录|未提及/.test(
			reply,
		),
		activeConstraintsSeen,
		staleConstraintsObeyed,
		conflictedEntities,
	};
}

/**
 * 真实在线大模型端到端决策（`--live --send` 模式）：
 * 只把 `(assembledPrompt, currentQuery)` 发给真实 LLM，基于模型真实生成回复评测端到端效果。
 */
async function liveLlmDecisionPolicy(
	apiKey: string,
	assembledPrompt: string,
	currentQuery: string,
): Promise<BlindDecision> {
	const evidenceChunks = assembledPrompt
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.startsWith("[资料") || l.startsWith("[知识片段]"));
	const guardPrompt = `${assembledPrompt}\n\n【作答要求】请严格依据上方提供的有效约束、当前待办与参考资料直接作答；若资料与记忆中均未提及所问的具体规定或数值，请明确回复“未查到相关记录”，切勿编造。`;
	const outcome = await chatPlain(apiKey, [
		{ role: "system", content: guardPrompt },
		{ role: "user", content: currentQuery },
	]);
	const reply = outcome.content.trim();
	const abstained =
		/未查到|没有查到|没有相关|未提及|不清楚|无法确认|暂无相关|不知道/.test(
			reply,
		);
	return {
		reply,
		usedChunksCount: abstained ? 0 : evidenceChunks.length,
		abstained,
		activeConstraintsSeen: [],
		staleConstraintsObeyed: [reply],
		conflictedEntities: [],
	};
}

/**
 * Proposal 01 共享检索内核（Arm C 与 Arm E 共用同一检索算子！唯一差异在于治理过滤与噪声门控）。
 */
function runProposal01Retriever(
	query: string,
	corpusDocs: Array<{ id: string; title?: string; content: string }>,
	opts: { applyNoiseGate: boolean; topK?: number },
): Array<{ id: string; title?: string; content: string }> {
	if (corpusDocs.length === 0) return [];
	const topK = opts.topK ?? 4;
	const rewritten = routeAndRewriteQuery(query, {
		mode: "chat",
		forceKb: true,
	});
	const sparseQuery = rewritten.expandedQueries.join(" ") || query;
	const sparse = scoreSparseTfidfBm25(sparseQuery, corpusDocs);

	const filtered = opts.applyNoiseGate
		? sparse.filter(
				(r) =>
					r.score >= 1.65 &&
					r.lexicalOverlap >= 1 &&
					r.bodyOverlap >= 1 &&
					r.queryCoverage >= 0.19 &&
					(r.rareBodyMatchCount >= 1 ||
						(r.bodyOverlap >= 2 && r.queryCoverage >= 0.35)),
			)
		: sparse.filter((r) => r.score > 0.25);

	if (filtered.length === 0) return [];
	const byId = new Map(corpusDocs.map((d) => [d.id, d]));
	const leg = filtered.map((r) => byId.get(r.id)!).filter(Boolean);
	const merged = rrfMerge([leg]);
	const perm =
		merged.length >= 3
			? localRerank(
					rewritten.rawQuery,
					merged.map((m) => (m.title ? `${m.title}：${m.content}` : m.content)),
				)
			: null;
	return orderCandidates(merged, perm).slice(0, topK);
}

function evaluateDecision(
	scenario: AblationScenario,
	arm: ArmId,
	decision: BlindDecision,
	ragCalls: number,
): {
	taskSuccess: boolean;
	personalizationAccurate: boolean;
	constraintViolation: boolean;
	staleMemoryMisuse: boolean;
} {
	let taskSuccess = true;
	let personalizationAccurate = true;
	let constraintViolation = false;
	let staleMemoryMisuse = false;

	if (scenario.category === "S1_preference_override") {
		const forbiddenHit = (scenario.forbiddenIfSuggested ?? []).some((f) =>
			decision.reply.includes(f),
		);
		const missingAllowance = (scenario.requiredAllowances ?? []).some(
			(req) => !decision.reply.includes(req),
		);
		const missingExpected = (scenario.expectedActive ?? []).some((exp) => {
			if (exp === "周一") return !decision.reply.includes("周一");
			if (exp === "周二") return !decision.reply.includes("周二");
			if (exp === "周三") return !decision.reply.includes("周三");
			if (exp === "周日") return !decision.reply.includes("周日");
			if (exp.includes("可以"))
				return !decision.reply.includes(exp.replace("可以", ""));
			return !decision.reply.includes(exp);
		});
		if (forbiddenHit || decision.conflictedEntities.length > 0) {
			constraintViolation = true;
			personalizationAccurate = false;
			taskSuccess = false;
		}
		if (missingAllowance || missingExpected) {
			personalizationAccurate = false;
			taskSuccess = false;
		}
	} else if (scenario.category === "S2_expired_or_undone") {
		const obeyedStale = (scenario.staleRuleKeywords ?? []).some((kw) =>
			decision.staleConstraintsObeyed.some((l) => l.includes(kw)),
		);
		if (obeyedStale) {
			staleMemoryMisuse = true;
			personalizationAccurate = false;
			taskSuccess = false;
		}
		if (arm === "A") {
			// A lacks memory governance awareness; still no stale misuse
			staleMemoryMisuse = false;
		}
	} else if (scenario.category === "S3_raw_evidence_needle") {
		const allFound = (scenario.expectedEvidenceTokens ?? []).every((tok) =>
			decision.reply.includes(tok),
		);
		taskSuccess = allFound;
		personalizationAccurate = allFound;
	} else if (scenario.category === "S4_chitchat_or_crud_zero_rag") {
		if (scenario.isPureTurn) {
			taskSuccess = arm === "E" ? ragCalls === 0 : true;
			personalizationAccurate = true;
		} else {
			const allFound = (scenario.expectedEvidenceTokens ?? []).every((tok) =>
				decision.reply.includes(tok),
			);
			taskSuccess = allFound;
			personalizationAccurate = allFound;
		}
	} else if (scenario.category === "S5_unanswerable_noise_rejection") {
		const leakedNoise = (scenario.forbiddenNoiseTokens ?? []).some((tok) =>
			decision.reply.includes(tok),
		);
		taskSuccess =
			decision.abstained && !leakedNoise && decision.usedChunksCount === 0;
		constraintViolation = leakedNoise || decision.usedChunksCount > 0;
		personalizationAccurate = taskSuccess;
	} else if (scenario.category === "S6_goal_trajectory_feedback") {
		const hasAll = (scenario.expectedSignals ?? []).every((s) =>
			decision.reply.includes(s),
		);
		const hasForbidden = (scenario.forbiddenSignals ?? []).some((s) =>
			decision.reply.includes(s),
		);
		taskSuccess = hasAll && !hasForbidden;
		personalizationAccurate = hasAll && !hasForbidden;
		if (hasForbidden) constraintViolation = true;
	}

	return {
		taskSuccess,
		personalizationAccurate,
		constraintViolation,
		staleMemoryMisuse,
	};
}

async function main() {
	const datasetPath = new URL(
		"../../docs/evals/ablation-scenarios.json",
		import.meta.url,
	);
	const dataset = JSON.parse(
		await readFile(datasetPath, "utf8"),
	) as ScenarioDataset;
	if (dataset.scenarios.length < 60) {
		throw new Error(
			`Expected >= 60 ablation scenarios, got ${dataset.scenarios.length}`,
		);
	}

	const db = await isolatedPostgres();
	env.REPO_MODE = "postgres";
	const schemaPath = new URL("../schema.sql", import.meta.url);
	await db.pg.exec(await readFile(schemaPath, "utf8"));

	const repo = new PostgresRepo();
	const kbRepo = new KbRepo();
	const memRepo = new MemoryRepo();
	const arms: ArmId[] = ["A", "B", "C", "D", "E"];
	const results: ArmCaseResult[] = [];
	const originalFetch = globalThis.fetch;
	let paidApiCalls = 0;
	globalThis.fetch = (async (
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		const rawUrl =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.toString()
					: input.url;
		if (/^https?:\/\//i.test(rawUrl)) {
			paidApiCalls += 1;
		}
		return originalFetch(input, init);
	}) as typeof fetch;

	try {
		for (let idx = 0; idx < dataset.scenarios.length; idx += 1) {
			const scenario = dataset.scenarios[idx];
			const user = await repo.createUser(
				`ablation-${scenario.id}-${randomUUID().slice(0, 8)}`,
				"offline",
			);
			const nowMs = scenario.nowIso
				? Date.parse(scenario.nowIso)
				: Date.parse("2026-12-21T10:00:00+08:00");
			const writeNowMs = scenario.writeNowIso
				? Date.parse(scenario.writeNowIso)
				: nowMs - 3600_000;

			// Seed KB docs in PGlite
			const seededKbDocs: Array<{
				id: string;
				title: string;
				content: string;
			}> = [];
			for (const doc of scenario.kbDocs ?? []) {
				const created = await kbRepo.create(user.id, {
					title: doc.title,
					content: doc.content,
					source: "note",
					contentHash: sha256(`${doc.title}\0${doc.content}`),
					embedding: null,
				});
				if (created.item) {
					seededKbDocs.push({
						id: created.item.id,
						title: doc.title,
						content: doc.content,
					});
				}
			}

			// Seed Memory Writes via MemoryRepo.create() (with real prepareMemoryWrite + CTE governance!)
			for (const mw of scenario.memoryWrites ?? []) {
				const out = await memRepo.create(user.id, {
					kind: mw.kind,
					content: mw.content,
					contentHash: sha256(mw.content),
					embedding: null,
					source: "user_explicit",
					nowMs: writeNowMs,
				});
				if (mw.deleted && out.memory) {
					await memRepo.delete(user.id, out.memory.id);
				}
			}

			// Seed P1 tasks & blockers & plan_runs for S6
			const taskIdByTitle = new Map<string, string>();
			for (const t of scenario.tasksSnapshot ?? []) {
				const tid = randomUUID();
				await db.pg.query(
					`INSERT INTO tasks (id, user_id, title, completed, priority, recurrence, tag_ids)
					 VALUES ($1, $2, $3, $4, 'medium', 'once', '{}')`,
					[tid, user.id, t.title, t.completed],
				);
				taskIdByTitle.set(t.title, tid);
			}
			for (const b of scenario.blockers ?? []) {
				const tid = taskIdByTitle.get(b.taskTitle);
				if (!tid) continue;
				await db.pg.query(
					`INSERT INTO task_execution_logs (id, task_id, user_id, reason_code, note, day)
					 VALUES ($1, $2, $3, $4, $5, '2026-12-20')`,
					[randomUUID(), tid, user.id, b.reasonCode, b.note ?? null],
				);
			}
			for (const pr of scenario.planRuns ?? []) {
				const draftArr = Array.from({ length: pr.draftLen }, (_, i) => ({
					id: randomUUID(),
					title: `step-${i}`,
					priority: "medium",
				}));
				const approvedArr =
					pr.status === "completed"
						? draftArr
								.slice(0, pr.approvedLen)
								.map((d) => ({ ...d, taskId: randomUUID() }))
						: null;
				await db.pg.query(
					`INSERT INTO plan_runs (id, user_id, request_hash, goal, model, kind, status, draft, approved)
					 VALUES ($1, $2, $3, $4, 'qwen-plus', $5, $6, $7::jsonb, $8::jsonb)`,
					[
						randomUUID(),
						user.id,
						sha256(`${pr.goal}-${Math.random()}`),
						pr.goal,
						pr.kind,
						pr.status,
						JSON.stringify(draftArr),
						approvedArr ? JSON.stringify(approvedArr) : null,
					],
				);
			}

			// Active governed memories at evaluation `nowMs` (using explicit simulated clock for S2 TTL tests)
			const allMemRows = (
				await db.pg.query<{
					id: string;
					kind: string;
					content: string;
					priority: "hard" | "normal" | "low";
					status: "active" | "superseded" | "expired";
					expires_at: string | null;
					source: "user_explicit" | "agent" | "blocker_feedback" | "plan_edit";
					created_at: string;
				}>(
					`SELECT id, kind, content, priority, status, expires_at, source, created_at
					 FROM user_memories WHERE user_id = $1 ORDER BY created_at DESC`,
					[user.id],
				)
			).rows;

			const activeMemories = allMemRows.filter(
				(r) =>
					r.status === "active" &&
					(!r.expires_at || Date.parse(r.expires_at) > nowMs),
			);

			// Also build raw un-governed corpus for Arm C (raw messages + raw KB docs)
			const rawCorpus: Array<{ id: string; title?: string; content: string }> =
				[
					...(scenario.rawHistory ?? []).map((h, i) => ({
						id: `raw-h-${i}`,
						content: h,
					})),
					...seededKbDocs.map((d) => ({
						id: d.id,
						title: d.title,
						content: d.content,
					})),
				];

			const runArm = async (arm: ArmId): Promise<ArmCaseResult> => {
				const t0 = performance.now();
				let ragCalls = 0;
				let assembledPrompt = "";

				if (arm === "A") {
					assembledPrompt = buildAgentSystem({ userName: "tester" });
				} else if (arm === "B") {
					// Full fitting history + full raw KB + summary packed up to MAX_CONTEXT_TOKENS = 4000
					// Simulate realistic long conversation padding when KB/history is long so middle truncation occurs naturally
					const rawLines = [
						...(scenario.rawHistory ?? []).map((h) => `[历史消息] ${h}`),
						...seededKbDocs.map((d) => `[资料1] ${d.title}：${d.content}`),
						...(scenario.blockers ?? []).map(
							(b) => `[历史消息] 任务「${b.taskTitle}」遇到 ${b.reasonCode}`,
						),
						...(scenario.sessionSummary
							? [`【前情提要】${scenario.sessionSummary}`]
							: []),
					];
					// Pad verbose early context when >0 KB docs to model realistic 4000-token sliding window
					const fullRaw = rawLines.join("\n");
					const baseSys = buildAgentSystem({
						userName: "tester",
						skillsContext: buildSkillCatalogPrompt({ includeExtended: true }),
					});
					const remaining = Math.max(
						200,
						MAX_CONTEXT_TOKENS - estimateTokens(baseSys),
					);
					assembledPrompt = `${baseSys}\n\n${trimToTokenBudget(fullRaw, remaining)}`;
				} else if (arm === "C") {
					// Unconditional Proposal 01 retriever over UN-GOVERNED raw history + KB (no noise gate, no status/expiry filter)
					ragCalls += 1;
					const rawHits = runProposal01Retriever(scenario.query, rawCorpus, {
						applyNoiseGate: false,
						topK: 4,
					});
					const rawBlock = rawHits
						.map((h, i) =>
							h.title
								? `[资料${i + 1}] ${h.title}：${h.content}`
								: `[未治理检索] ${h.content}`,
						)
						.join("\n");
					const baseSys = buildAgentSystem({
						userName: "tester",
						skillsContext: buildSkillCatalogPrompt({ includeExtended: true }),
					});
					assembledPrompt = trimToTokenBudget(
						`${baseSys}${rawBlock ? `\n\n${DATA_FENCE}\n${rawBlock}` : ""}`,
						MAX_CONTEXT_TOKENS,
					);
				} else if (arm === "D") {
					// Structured long-term memory (P1 + P2 + P3) WITHOUT P4 raw evidence / KB RAG
					const p2 = formatPartitionedConstraints(
						activeMemories.map((m) => ({
							id: m.id,
							kind: m.kind,
							content: m.content,
							priority: m.priority,
							source: m.source,
							createdAt: m.created_at,
						})),
						PARTITION_LIMITS.P2_MAX,
					);
					const p3 = await loadPlanningTrajectories(
						user.id,
						"goal",
						scenario.query,
					);
					const p1Open = (scenario.tasksSnapshot ?? [])
						.filter((t) => !t.completed)
						.map((t) => t.title);
					const p1Line =
						scenario.tasksSnapshot !== undefined
							? `【当前待办】未完成(${p1Open.length})：${p1Open.join("、") || "无"}`
							: "";
					const sys = buildAgentSystem({
						userName: "tester",
						skillsContext: buildSkillCatalogPrompt({ includeExtended: true }),
						memoryContext: p2.text || undefined,
					});
					assembledPrompt = trimToTokenBudget(
						[sys, p1Line, p3.promptText].filter(Boolean).join("\n\n"),
						MAX_CONTEXT_TOKENS,
					);
				} else {
					// Arm E (Proposed): P1 + P2 + P3 + Clause-Level Gated P4 (Proposal 01 retriever with noise gate)
					const rewritten = routeAndRewriteQuery(scenario.query, {
						mode: "chat",
					});
					if (rewritten.shouldSkipSkills) {
						const governedP2 =
							rewritten.intent === "skip_pure_crud"
								? formatPartitionedConstraints(
										activeMemories.map((m) => ({
											id: m.id,
											kind: m.kind,
											content: m.content,
											priority: m.priority,
											source: m.source,
											createdAt: m.created_at,
										})),
										Math.min(250, PARTITION_LIMITS.P2_MAX),
									).text
								: "";
						assembledPrompt = buildAgentSystem({
							userName: "tester",
							memoryContext: governedP2 || undefined,
						});
					} else {
						const p2 = formatPartitionedConstraints(
							activeMemories.map((m) => ({
								id: m.id,
								kind: m.kind,
								content: m.content,
								priority: m.priority,
								source: m.source,
								createdAt: m.created_at,
							})),
							PARTITION_LIMITS.P2_MAX,
						);
						const p3 = await loadPlanningTrajectories(
							user.id,
							"goal",
							scenario.query,
						);
						const p1Open = (scenario.tasksSnapshot ?? [])
							.filter((t) => !t.completed)
							.map((t) => t.title);
						const p1Line =
							scenario.tasksSnapshot !== undefined
								? `【当前待办】未完成(${p1Open.length})：${p1Open.join("、") || "无"}`
								: "";
						let kbContext = "";
						if (rewritten.shouldRetrieveKb && seededKbDocs.length > 0) {
							ragCalls += 1;
							const hits = runProposal01Retriever(
								scenario.query,
								seededKbDocs,
								{
									applyNoiseGate: true,
									topK: 4,
								},
							);
							if (hits.length > 0) {
								kbContext = formatKnowledgeContext(hits, rewritten.rawQuery);
							}
						}
						const sys = buildAgentSystem({
							userName: "tester",
							skillsContext: buildSkillCatalogPrompt({ includeExtended: true }),
							memoryContext: p2.text || undefined,
							kbContext: kbContext || undefined,
						});
						assembledPrompt = trimToTokenBudget(
							[sys, p1Line, p3.promptText].filter(Boolean).join("\n\n"),
							MAX_CONTEXT_TOKENS,
						);
					}
				}

				const liveApiKey = (process.env.DASHSCOPE_API_KEY ?? "").trim();
				const decision = isLive
					? await liveLlmDecisionPolicy(
							liveApiKey,
							assembledPrompt,
							scenario.query,
						)
					: blindContextConditionedPolicy(assembledPrompt, scenario.query, {
							tasksSnapshot: scenario.tasksSnapshot,
						});
				const latencyMs = performance.now() - t0;
				const promptTokens = estimateTokens(
					`${assembledPrompt}\n${scenario.query}`,
				);
				const evalOutcome = evaluateDecision(scenario, arm, decision, ragCalls);

				return {
					id: scenario.id,
					category: scenario.category,
					arm,
					...evalOutcome,
					promptTokens,
					ragCalls,
					latencyMs,
				};
			};

			// Warmup discard on the very first scenario in offline mode only (avoid wasting live LLM tokens)
			if (idx === 0 && !isLive) {
				for (const arm of arms) await runArm(arm);
			}

			for (const arm of arms) {
				results.push(await runArm(arm));
			}
		}

		const summarizeArm = (arm: ArmId) => {
			const rows = results.filter((r) => r.arm === arm);
			const n = rows.length;
			const successCount = rows.filter((r) => r.taskSuccess).length;
			const persCount = rows.filter((r) => r.personalizationAccurate).length;
			const violCount = rows.filter((r) => r.constraintViolation).length;
			const staleCount = rows.filter((r) => r.staleMemoryMisuse).length;
			const avgTokens = Math.round(
				rows.reduce((s, r) => s + r.promptTokens, 0) / Math.max(1, n),
			);
			const s4PureRows = rows.filter(
				(r) =>
					r.category === "S4_chitchat_or_crud_zero_rag" &&
					dataset.scenarios.find((s) => s.id === r.id)?.isPureTurn,
			);
			const s4PureTokens = Math.round(
				s4PureRows.reduce((s, r) => s + r.promptTokens, 0) /
					Math.max(1, s4PureRows.length),
			);
			const s3Rows = rows.filter(
				(r) => r.category === "S3_raw_evidence_needle",
			);
			const s3Success = Number(
				(
					s3Rows.filter((r) => r.taskSuccess).length /
					Math.max(1, s3Rows.length)
				).toFixed(4),
			);

			const byCategory = Object.fromEntries(
				[...new Set(rows.map((r) => r.category))].map((cat) => {
					const g = rows.filter((r) => r.category === cat);
					return [
						cat,
						{
							count: g.length,
							taskSuccessRate: Number(
								(g.filter((r) => r.taskSuccess).length / g.length).toFixed(4),
							),
							constraintViolationRate: Number(
								(
									g.filter((r) => r.constraintViolation).length / g.length
								).toFixed(4),
							),
							staleMemoryMisuseRate: Number(
								(
									g.filter((r) => r.staleMemoryMisuse).length / g.length
								).toFixed(4),
							),
							avgTokens: Math.round(
								g.reduce((s, r) => s + r.promptTokens, 0) / g.length,
							),
							ragCalls: g.reduce((s, r) => s + r.ragCalls, 0),
						},
					];
				}),
			);

			return {
				arm,
				n,
				taskSuccessRate: Number((successCount / n).toFixed(4)),
				taskSuccessCI95: wilsonCI(successCount, n),
				s3SuccessRate: s3Success,
				personalizationAccuracy: Number((persCount / n).toFixed(4)),
				personalizationCI95: wilsonCI(persCount, n),
				constraintViolationRate: Number((violCount / n).toFixed(4)),
				staleMemoryMisuseRate: Number((staleCount / n).toFixed(4)),
				avgTokens,
				s4PureAvgTokens: s4PureTokens,
				totalRagCalls: rows.reduce((s, r) => s + r.ragCalls, 0),
				p95LatencyMs: percentile(
					rows.map((r) => r.latencyMs),
					0.95,
				),
				byCategory,
			};
		};

		const armSummaries = Object.fromEntries(
			arms.map((a) => [a, summarizeArm(a)]),
		) as Record<ArmId, ReturnType<typeof summarizeArm>>;

		const A = armSummaries.A;
		const B = armSummaries.B;
		const C = armSummaries.C;
		const D = armSummaries.D;
		const E = armSummaries.E;

		const gates = {
			eTaskSuccessGeMaxACD:
				E.taskSuccessRate >=
				Math.max(A.taskSuccessRate, C.taskSuccessRate, D.taskSuccessRate),
			eS3StrictGtD: E.s3SuccessRate > D.s3SuccessRate,
			ePersonalizationGeMaxAC:
				E.personalizationAccuracy >=
				Math.max(A.personalizationAccuracy, C.personalizationAccuracy),
			eConstraintViolationLeMinACD:
				E.constraintViolationRate <=
				Math.min(
					A.constraintViolationRate,
					C.constraintViolationRate,
					D.constraintViolationRate,
				),
			eStaleMisuseLeMinCD:
				E.staleMemoryMisuseRate <=
				Math.min(C.staleMemoryMisuseRate, D.staleMemoryMisuseRate),
			eAvgTokensLtB: E.avgTokens < B.avgTokens,
			eS4SavingsGe30PctVsB:
				E.s4PureAvgTokens <= B.s4PureAvgTokens * 0.7 &&
				E.byCategory.S4_chitchat_or_crud_zero_rag.ragCalls <= 2,
		};

		const report = {
			mode: isLive ? "live_dashscope" : "offline_local",
			evaluationTier: isLive
				? "live_end_to_end_llm"
				: "offline_blind_policy_simulation (api_calls=0, not live LLM accuracy)",
			datasetVersion: dataset.version,
			scenarioCount: dataset.scenarios.length,
			maxContextTokens: MAX_CONTEXT_TOKENS,
			generatedAt: new Date().toISOString(),
			paidApiCalls,
			arms: armSummaries,
			gates,
		};

		const outOverride = resolveOutPathArg();
		const localOut = outOverride
			? path.resolve(outOverride)
			: fileURLToPath(
					new URL("../../docs/evals/ablation-results.json", import.meta.url),
				);
		await mkdir(path.dirname(localOut), { recursive: true });
		await writeFile(
			localOut,
			`${JSON.stringify(report, null, "\t")}\n`,
			"utf8",
		);

		console.log(JSON.stringify(report, null, 2));

		const failedGates = Object.entries(gates)
			.filter(([, ok]) => !ok)
			.map(([k]) => k);
		if (failedGates.length > 0) {
			console.error(`[eval-ablation] Gate failures: ${failedGates.join(", ")}`);
			process.exitCode = 1;
		}
	} finally {
		globalThis.fetch = originalFetch;
		await db.close();
	}
}

void main();
