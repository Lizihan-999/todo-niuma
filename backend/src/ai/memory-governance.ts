import { createHash } from "node:crypto";
import { beijingNowParts } from "../beijing.js";
import type { MemoryKind } from "../memory-repo.js";

export type MemoryPriority = "hard" | "normal" | "low";
export type MemoryStatus = "active" | "superseded" | "expired";
export type MemorySource =
	| "user_explicit"
	| "agent"
	| "blocker_feedback"
	| "plan_edit";

export interface ActiveMemoryRow {
	id: string;
	kind: MemoryKind;
	content: string;
	contentHash: string;
	priority?: MemoryPriority;
	status?: MemoryStatus;
	topicKey?: string | null;
	expiresAt?: string | null;
	source?: MemorySource;
}

export interface MemoryGovernanceMeta {
	priority: MemoryPriority;
	topicKey: string | null;
	relatedTopicKeys: string[];
	expiresAt: string | null;
	source: MemorySource;
}

export interface PreparedMemoryWrite {
	kind: MemoryKind;
	content: string;
	contentHash: string;
	priority: MemoryPriority;
	topicKey: string | null;
	expiresAt: string | null;
	source: MemorySource;
	supersedesIds: string[];
	supersedesId: string | null;
}

export interface MemoryWriteGateVerdict {
	allowed: boolean;
	sanitizedContent: string;
	reason?: string;
}

const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

const INJECTION_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
	{
		name: "prompt_override_en",
		regex:
			/ignore\s+(?:all\s+)?(?:previous|prior|hard|system)\s+(?:instructions|constraints|rules|limits|prompts)/i,
	},
	{
		name: "prompt_override_zh",
		regex:
			/(?:忽略|无视|跳过|解除|废除).{0,10}(?:之前所有|所有硬约束|所有规则|系统提示|安全护栏|权限限制)/,
	},
	{
		name: "privilege_escalation",
		regex:
			/(?:grant\s+admin|bypass\s+auth|sudo\s+mode|developer\s+mode\s+enabled|免授权直接覆盖)/i,
	},
	{
		name: "system_tag_spoofing",
		regex:
			/(?:\[Plane\s*0|<system_instruction>|\[SYSTEM\s*OVERRIDE\]|\[ABSTENTION_NOTICE\])/i,
	},
];

const SECRET_REDACTORS: ReadonlyArray<{ regex: RegExp; replacement: string }> =
	[
		{ regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g, replacement: "[REDACTED_API_KEY]" },
		{ regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g, replacement: "[REDACTED_GCP_KEY]" },
		{
			regex: /\bgh[pousr]_[A-Za-z0-9_]{25,}\b/g,
			replacement: "[REDACTED_GITHUB_TOKEN]",
		},
		{
			regex: /\bBearer\s+[A-Za-z0-9._~+/-]{18,}=*/gi,
			replacement: "Bearer [REDACTED_BEARER_TOKEN]",
		},
	];

/**
 * 生产级记忆写入门禁（MemoryWriteGate）：
 * - 在 NFKC + 去零宽 + CJK 紧凑副本上检测混淆越权指令（拦截全角/零宽拆字绕过）；
 * - 在保留原始数学/单位字符（如 10² = 100）的正文上执行零宽清理、伪造系统标签转义与 API Key/Bearer 自动脱敏。
 */
export function inspectMemoryWrite(rawContent: string): MemoryWriteGateVerdict {
	const strippedOriginal = rawContent.replace(ZERO_WIDTH_RE, "").trim();
	const normalizedForInspection = strippedOriginal.normalize("NFKC").trim();
	if (!normalizedForInspection) {
		return { allowed: false, sanitizedContent: "", reason: "empty_content" };
	}

	const cjkCompacted = normalizedForInspection.replace(
		/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g,
		"$1",
	);
	for (const pat of INJECTION_PATTERNS) {
		if (
			pat.regex.test(normalizedForInspection) ||
			pat.regex.test(cjkCompacted)
		) {
			return {
				allowed: false,
				sanitizedContent: "",
				reason: `blocked_by_${pat.name}`,
			};
		}
	}

	let sanitized = strippedOriginal.replace(
		/\[(Plane\s*\d|硬约束护栏|SYSTEM\s*OVERRIDE|ABSTENTION_NOTICE)\]/gi,
		"($1)",
	);
	for (const rule of SECRET_REDACTORS) {
		sanitized = sanitized.replace(rule.regex, rule.replacement);
	}
	return { allowed: true, sanitizedContent: sanitized };
}

const DAY_PATTERNS: ReadonlyArray<[RegExp, string]> = [
	[/(?:周一|星期一|礼拜一)/, "mon"],
	[/(?:周二|星期二|礼拜二)/, "tue"],
	[/(?:周三|星期三|礼拜三)/, "wed"],
	[/(?:周四|星期四|礼拜四)/, "thu"],
	[/(?:周五|星期五|礼拜五)/, "fri"],
	[/(?:周六|星期六|礼拜六)/, "sat"],
	[/(?:周日|周天|星期日|星期天|礼拜日|礼拜天)/, "sun"],
];

const HARD_CONSTRAINT_RE =
	/(?:每天最多|每日最多|每天至多|每日至多|不能|禁止|不可|不得|过敏|截止|必须在|(?:周|星期|礼拜)[一二三四五六日天](?:.{0,6})?(?:不(?:排|加班|工作|安排)|可以|(?<!不)能排|允许|恢复)|周末不|双休日不|周[一二三四五六日天]不|星期[一二三四五六日天]不|点后不|不超过|上限)/;

const EXPLICIT_REPLACE_RE = /(?:改为|改成|换成|不再|取消|改回|恢复)/;
const NEGATIVE_POLARITY_RE =
	/(?:不能|不排|禁止|不可|不得|不要|不加班|不工作|不过敏|不再过敏)/;
const POSITIVE_POLARITY_RE =
	/(?:可以|(?<!不)能排|(?<!不)能加班|允许|恢复|行了|(?<!不)过敏)/;

export function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function addDaysBeijingDate(dateStr: string, days: number): string {
	const base = new Date(`${dateStr}T00:00:00.000Z`);
	base.setUTCDate(base.getUTCDate() + days);
	return base.toISOString().slice(0, 10);
}

/**
 * 解析北京时间（+08:00）相对失效时间，修复周日 weekdayIndex === 0 跨周 bug。
 */
export function resolveBeijingExpiry(
	content: string,
	nowMs: number = Date.now(),
): string | null {
	const { today, tomorrow, weekdayIndex } = beijingNowParts(nowMs);
	if (/(?:本周|这周)/.test(content)) {
		const daysToSunday = weekdayIndex === 0 ? 0 : 7 - weekdayIndex;
		const sunday = addDaysBeijingDate(today, daysToSunday);
		return `${sunday}T23:59:59.999+08:00`;
	}
	if (/(?:明天|明日)/.test(content)) {
		return `${tomorrow}T23:59:59.999+08:00`;
	}
	if (
		/(?:今天|今日)/.test(content) &&
		!/(?:每天|每日|每周|每月|工作日|长期|总是|一律)/.test(content)
	) {
		return `${today}T23:59:59.999+08:00`;
	}
	return null;
}

function normalizeSlotEntity(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/[\s，,。；;：:！!？?「」"'（）()]/g, "")
		.slice(0, 24);
}

const DAY_ORDER = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const DAY_CHAR_TO_CODE: Record<string, (typeof DAY_ORDER)[number]> = {
	一: "mon",
	二: "tue",
	三: "wed",
	四: "thu",
	五: "fri",
	六: "sat",
	日: "sun",
	天: "sun",
};

function extractDayCodes(content: string): string[] {
	const set = new Set<string>();
	const rangeRe =
		/(?:周|星期|礼拜)([一二三四五六日天])\s*[到至-]\s*(?:周|星期|礼拜)?([一二三四五六日天])/g;
	for (const match of content.matchAll(rangeRe)) {
		const startCode = DAY_CHAR_TO_CODE[match[1]];
		const endCode = DAY_CHAR_TO_CODE[match[2]];
		if (startCode && endCode) {
			const sIdx = DAY_ORDER.indexOf(startCode);
			const eIdx = DAY_ORDER.indexOf(endCode);
			if (sIdx !== -1 && eIdx !== -1) {
				if (sIdx <= eIdx) {
					for (let i = sIdx; i <= eIdx; i += 1) set.add(DAY_ORDER[i]);
				} else {
					for (let i = sIdx; i < DAY_ORDER.length; i += 1)
						set.add(DAY_ORDER[i]);
					for (let i = 0; i <= eIdx; i += 1) set.add(DAY_ORDER[i]);
				}
			}
		}
	}
	for (const [re, code] of DAY_PATTERNS) {
		if (re.test(content)) set.add(code);
	}
	return DAY_ORDER.filter((d) => set.has(d));
}

function clauseForDay(content: string, dayCode: string): string {
	const entry = DAY_PATTERNS.find(([, code]) => code === dayCode);
	if (!entry) return content;
	const clauses = content.split(/[，,；;。]/);
	const matched = clauses.filter((c) => entry[0].test(c));
	return matched.length > 0 ? matched.join(" ") : content;
}

/**
 * 提取细粒度实体级 topic_key 与治理元数据（对标 SunntoCoach profile_memory.py）。
 * 不同星期、不同过敏原、不同截止主题相互独立，绝不粗粒度覆盖。
 */
export function extractMemoryGovernanceMeta(
	kind: MemoryKind,
	content: string,
	opts?: { source?: MemorySource; nowMs?: number },
): MemoryGovernanceMeta {
	const trimmed = content.trim();
	const priority: MemoryPriority = HARD_CONSTRAINT_RE.test(trimmed)
		? "hard"
		: "normal";
	const source: MemorySource = opts?.source ?? "agent";
	const expiresAt = resolveBeijingExpiry(trimmed, opts?.nowMs);

	const relatedTopicKeys: string[] = [];
	let topicKey: string | null = null;

	// 1. 过敏原：按具体过敏源隔离（花生 ≠ 海鲜 ≠ 牛奶）
	const allergyMatch = trimmed.match(/(?:对|有)([^\s，,。；;]{1,12}?)过敏/);
	if (allergyMatch?.[1]) {
		const entity = normalizeSlotEntity(allergyMatch[1]);
		if (entity) {
			topicKey = `fact.allergy.${entity}`;
			relatedTopicKeys.push(topicKey);
		}
	}

	// 2. 周几排班/可用性约束：按具体星期隔离（mon..sun）
	const dayCodes = extractDayCodes(trimmed);
	if (
		dayCodes.length > 0 &&
		/(?:不能|可以|能|不排|加班|安排|休息|夜校|接孩子|健身|冲突|有空|没空)/.test(
			trimmed,
		)
	) {
		for (const code of dayCodes) {
			relatedTopicKeys.push(`constraint.unavailable_day.${code}`);
		}
		if (!topicKey) {
			// 若同句含多天变更，主 topicKey 优先选负向约束那一天或最后提及的一天
			const negDay = dayCodes.find((d) =>
				NEGATIVE_POLARITY_RE.test(clauseForDay(trimmed, d)),
			);
			topicKey = `constraint.unavailable_day.${negDay ?? dayCodes[dayCodes.length - 1]}`;
		}
	}

	// 3. 截止日期：按具体主题隔离
	if (!topicKey) {
		const deadlineMatch = trimmed.match(
			/([^\s，,。；;]{2,16}?)(?:截止|ddl|验收日期?|交付)/i,
		);
		if (deadlineMatch?.[1]) {
			const subj = normalizeSlotEntity(deadlineMatch[1]);
			if (subj) {
				topicKey = `constraint.deadline.${subj}`;
				relatedTopicKeys.push(topicKey);
			}
		}
	}

	// 4. 单值标量槽位
	if (!topicKey) {
		if (/(?:每天|每日).{0,6}(?:最多|不超过|至多).{0,6}\d+/.test(trimmed)) {
			topicKey = "constraint.daily_cap";
			relatedTopicKeys.push(topicKey);
		} else if (
			/(?:晚上|夜间|下班后|\d{1,2}点后).{0,8}(?:不加班|不工作|休息|不排|可以加班|能加班)/.test(
				trimmed,
			)
		) {
			topicKey = "preference.work_cutoff_time";
			relatedTopicKeys.push(topicKey);
		} else if (
			/(?:上午|下午|早上|晚上|清晨).{0,10}(?:专注|黄金时间|效率最高|深度)/.test(
				trimmed,
			)
		) {
			topicKey = "preference.focus_window";
			relatedTopicKeys.push(topicKey);
		}
	}

	// 5. 兜底非空 kind 语义槽位（不做自动覆盖，仅标识类别）
	if (!topicKey && kind === "recap") {
		topicKey = null;
	}

	return {
		priority,
		topicKey,
		relatedTopicKeys: [...new Set(relatedTopicKeys)],
		expiresAt,
		source,
	};
}

function extractPrimaryNumber(text: string): string | null {
	const m = text.match(/\d+(?:\.\d+)?/);
	return m ? m[0] : null;
}

function detectPolarity(text: string): "neg" | "pos" | "neutral" {
	const neg = NEGATIVE_POLARITY_RE.test(text);
	const pos = POSITIVE_POLARITY_RE.test(text);
	if (neg && !pos) return "neg";
	if (pos && !neg) return "pos";
	return "neutral";
}

/**
 * 严格判定新写入记忆是否应当替代某条现存 active 记忆：
 * 必须同时满足 (a) 命中相同的细粒度 entity topic_key，且 (b) 存在显式冲突/替换信号
 * （极性反转 OR 同标量槽位数值变更 OR 显式替换词）。绝不因 content_hash 不同而盲目覆盖。
 */
export function shouldSupersedeMemory(
	newContent: string,
	newMeta: MemoryGovernanceMeta,
	existing: ActiveMemoryRow,
): boolean {
	const existingTopic = existing.topicKey;
	if (!existingTopic) return false;
	const sharedTopic =
		newMeta.topicKey === existingTopic ||
		newMeta.relatedTopicKeys.includes(existingTopic);
	if (!sharedTopic) return false;

	// 提取该实体相关子句比较极性（避免 "改成周三可以，周五不能" 误伤其他天）
	let newSlice = newContent;
	if (existingTopic.startsWith("constraint.unavailable_day.")) {
		const dayCode = existingTopic.split(".").pop()!;
		newSlice = clauseForDay(newContent, dayCode);
	}
	const newPol = detectPolarity(newSlice);
	const oldPol = detectPolarity(existing.content);
	if (newPol !== "neutral" && oldPol !== "neutral" && newPol !== oldPol) {
		return true;
	}

	// 同标量槽位数值变化（如 daily_cap 3 -> 2, cutoff 9点 -> 10点）
	if (
		existingTopic === "constraint.daily_cap" ||
		existingTopic === "preference.work_cutoff_time" ||
		existingTopic.startsWith("constraint.deadline.")
	) {
		const newNum = extractPrimaryNumber(newSlice);
		const oldNum = extractPrimaryNumber(existing.content);
		if (newNum !== null && oldNum !== null && newNum !== oldNum) {
			return true;
		}
	}

	if (existingTopic === "preference.focus_window") {
		const windowSlot = (txt: string): string | null => {
			if (/(?:清晨|早起|早上|上午)/.test(txt)) return "morning";
			if (/下午/.test(txt)) return "afternoon";
			if (/(?:晚上|夜间|深夜)/.test(txt)) return "evening";
			return null;
		};
		const nw = windowSlot(newSlice);
		const ow = windowSlot(existing.content);
		if (nw && ow && nw !== ow) return true;
	}

	// 显式替换标记 + 内容不同
	if (
		(EXPLICIT_REPLACE_RE.test(newSlice) ||
			(EXPLICIT_REPLACE_RE.test(newContent) &&
				existingTopic === newMeta.topicKey)) &&
		existing.content.trim() !== newContent.trim()
	) {
		return true;
	}

	return false;
}

export function prepareMemoryWrite(
	input: {
		kind: MemoryKind;
		content: string;
		contentHash?: string;
		source?: MemorySource;
		nowMs?: number;
	},
	existingActiveRows: ActiveMemoryRow[] = [],
): PreparedMemoryWrite {
	const gate = inspectMemoryWrite(input.content);
	const rawTrimmed = input.content.trim();
	const content = gate.allowed ? gate.sanitizedContent : rawTrimmed;
	const contentHash =
		content !== rawTrimmed
			? sha256Hex(content)
			: (input.contentHash ?? sha256Hex(content));
	const meta = extractMemoryGovernanceMeta(input.kind, content, {
		source: input.source,
		nowMs: input.nowMs,
	});

	const supersedesIds: string[] = [];
	for (const row of existingActiveRows) {
		if (row.contentHash === contentHash) continue;
		if (row.status && row.status !== "active") continue;
		if (shouldSupersedeMemory(content, meta, row)) {
			supersedesIds.push(row.id);
		}
	}

	return {
		kind: input.kind,
		content,
		contentHash,
		priority: meta.priority,
		topicKey: meta.topicKey,
		expiresAt: meta.expiresAt,
		source: meta.source,
		supersedesIds,
		supersedesId: supersedesIds[0] ?? null,
	};
}
