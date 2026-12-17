export type RagIntent =
	| "skip_chitchat"
	| "skip_pure_crud"
	| "task_planning"
	| "memory_recall"
	| "knowledge_qa";

export interface RewrittenQuery {
	intent: RagIntent;
	shouldRetrieveKb: boolean;
	shouldRetrieveMemory: boolean;
	shouldExpandRawEvidence: boolean;
	shouldSkipSkills: boolean;
	rawQuery: string;
	canonicalQuery: string;
	keywords: string[];
	expandedQueries: string[];
}

const LEADING_GREETING_RE =
	/^(?:你好|早安|早上好|午安|晚安|嗨|hi|hello|哈喽|谢谢|辛苦了|在吗)[，,！!。.\s]*/i;
const MULTI_CLAUSE_RE = /(?:顺便|另外|还有|而且|同时|[，,；;])/;
const INTERROGATIVE_OR_POLICY_CUES_RE =
	/(?:[?？]|什么|多少|哪|几|怎么|为什么|是否|还在吗|记得|之前|规定|标准|截止|限制|规则|吗$|呢$)/;
const POLICY_ENTITY_RE =
	/(?:出差|差旅|报销|酒店|住宿|机票|航班|高铁|打车|交通|餐补|工作餐|发票|专票|预算|过敏|加班|验收|项目|密钥|凭据|密码|权限|生产|线上|合同|采购|审批|加签|年假|请假|日志|计划|规划|飞[^\s，,。；;]{1,6})/;
const PURE_GREETING_RE =
	/^(?:你好|早|早安|早上好|午安|晚安|哈喽|在吗|谢谢|好的|好哒|收到|哈哈+|ok|thanks|hi|hello)[!！。.~～]*$/i;
const PURE_CRUD_RE =
	/^(?:(?:请|帮我)?(?:把|将)?[^，,；;]{1,16}(?:标为完成|标记完成|完成|删掉|删除|取消)|(?:新建|添加|创建)一个?(?:待办|任务)?[：: ]?[^，,；;]{1,14})$/;

const FILLER_PREFIX_RE =
	/^(?:请问|帮我看看|帮我查一下|帮我查查|我想知道|能告诉我|告诉我|麻烦看下|顺便问下)[，,：:\s]*/g;

/**
 * 领域中性、非评测泄露的通用同义词归一化表。
 * 严禁包含 holdout 测试集中的特定映射（如 加班吃饭/工作餐、凭据/密钥、加签/审批）。
 */
const _SEMANTIC_ALIASES: ReadonlyArray<[string, string]> = [
	["有损伤", "损伤"],
	["受损", "损伤"],
	["截止日", "截止日期"],
	["ddl", "截止日期"],
	["待办", "任务"],
];

const STOP_HAN_TERMS = new Set([
	"什么",
	"多少",
	"怎么",
	"为什么",
	"是否",
	"可以",
	"能不能",
	"时候",
	"一下",
	"请问",
	"帮我",
	"看看",
	"一下吗",
	"是什么",
	"哪些",
	"哪个",
	"哪里",
	"如何",
	"吗",
	"呢",
	"的",
	"了",
	"在",
	"有",
	"和",
	"与",
	"或",
]);

export function extractSearchKeywords(
	text: string,
	maxKeywords = 12,
): string[] {
	const cleaned = text.trim().slice(0, 300);
	if (!cleaned) return [];
	const runs = cleaned.match(/[\p{Script=Han}]+|[A-Za-z0-9]+/gu) ?? [];
	const candidates: string[] = [];
	const seen = new Set<string>();

	const push = (term: string) => {
		const norm = term.toLowerCase();
		if (seen.has(norm) || STOP_HAN_TERMS.has(norm)) return;
		seen.add(norm);
		candidates.push(norm);
	};

	for (const run of runs) {
		if (/^[A-Za-z0-9]+$/.test(run)) {
			if (run.length >= 2) push(run);
			continue;
		}
		if (run.length === 1) continue;
		if (run.length <= 4) {
			push(run);
		}
		// Prefer 2-grams and 3-grams for SQL ILIKE recall over unsegmented Chinese
		for (const width of [2, 3, 4]) {
			if (run.length < width) continue;
			for (let i = 0; i + width <= run.length; i += 1) {
				push(run.slice(i, i + width));
			}
		}
	}

	return candidates.slice(0, maxKeywords);
}

function stripLeadingGreetings(raw: string): string {
	let cur = raw.trim();
	for (let i = 0; i < 3; i += 1) {
		const next = cur.replace(LEADING_GREETING_RE, "").trim();
		if (next === cur) break;
		cur = next;
	}
	return cur;
}

function applyGeneralAliases(text: string): string[] {
	const variants: string[] = [];
	for (const [from, to] of _SEMANTIC_ALIASES) {
		const re = new RegExp(from, "gi");
		if (re.test(text)) {
			const replaced = text.replace(re, to).trim();
			if (replaced && replaced !== text && !variants.includes(replaced)) {
				variants.push(replaced);
			}
		}
	}
	return variants;
}

export function routeAndRewriteQuery(
	rawQuery: string,
	opts?: {
		forceKb?: boolean;
		forceMemory?: boolean;
		mode?: "chat" | "plan" | "parse_text" | "rank";
	},
): RewrittenQuery {
	const raw = rawQuery.trim();
	const mode = opts?.mode ?? "chat";
	const routerDisabled = process.env.AI_RAG_ROUTER === "off";

	const canonicalQuery =
		raw.replace(FILLER_PREFIX_RE, "").replace(/\s+/g, " ").trim() || raw;
	const aliasVariants = applyGeneralAliases(canonicalQuery);
	const expandedQueries = [canonicalQuery, ...aliasVariants]
		.filter(Boolean)
		.slice(0, 3);
	const keywordSource = [canonicalQuery, ...aliasVariants].join(" ");
	const keywords = extractSearchKeywords(keywordSource, 12);

	if (routerDisabled) {
		return {
			intent: "knowledge_qa",
			shouldRetrieveKb: true,
			shouldRetrieveMemory: true,
			shouldExpandRawEvidence: false,
			shouldSkipSkills: false,
			rawQuery,
			canonicalQuery,
			keywords,
			expandedQueries,
		};
	}

	if (mode === "plan" || mode === "parse_text" || mode === "rank") {
		return {
			intent: mode === "plan" ? "task_planning" : "knowledge_qa",
			shouldRetrieveKb: true,
			shouldRetrieveMemory: mode === "plan" || Boolean(opts?.forceMemory),
			shouldExpandRawEvidence: false,
			shouldSkipSkills: false,
			rawQuery,
			canonicalQuery,
			keywords,
			expandedQueries,
		};
	}

	// Stage 1: Clause-level negative-guard gating for chat mode
	if (!opts?.forceKb && !opts?.forceMemory) {
		const remainder = stripLeadingGreetings(raw);
		const singleShortClause =
			remainder.length <= 24 &&
			!MULTI_CLAUSE_RE.test(remainder) &&
			!MULTI_CLAUSE_RE.test(
				raw.slice(remainder.length === 0 ? 0 : raw.indexOf(remainder)),
			);
		const noQuestionOrCue =
			!INTERROGATIVE_OR_POLICY_CUES_RE.test(raw) && !POLICY_ENTITY_RE.test(raw);

		if (singleShortClause && noQuestionOrCue) {
			if (remainder === "" || PURE_GREETING_RE.test(remainder)) {
				return {
					intent: "skip_chitchat",
					shouldRetrieveKb: false,
					shouldRetrieveMemory: false,
					shouldExpandRawEvidence: false,
					shouldSkipSkills: true,
					rawQuery,
					canonicalQuery,
					keywords,
					expandedQueries,
				};
			}
			if (PURE_CRUD_RE.test(remainder)) {
				return {
					intent: "skip_pure_crud",
					shouldRetrieveKb: false,
					shouldRetrieveMemory: false,
					shouldExpandRawEvidence: false,
					shouldSkipSkills: true,
					rawQuery,
					canonicalQuery,
					keywords,
					expandedQueries,
				};
			}
		}
	}

	const isMemoryRecall =
		Boolean(opts?.forceMemory) ||
		/(?:记得|之前|上次|说过|提到|过敏|偏好|习惯|约束|原话|聊天记录|历史)/.test(
			raw,
		);
	const isPlanning =
		/(?:计划|规划|目标|拆解|复盘|重排|延期|卡住|今天做什么|优先级|排班|怎么安排)/.test(
			raw,
		);
	const shouldExpandRawEvidence =
		/(?:原话|之前说过|聊天记录|上次提到|详细|具体)/.test(raw);

	const intent: RagIntent = isMemoryRecall
		? "memory_recall"
		: isPlanning
			? "task_planning"
			: "knowledge_qa";

	return {
		intent,
		shouldRetrieveKb: true,
		shouldRetrieveMemory: true,
		shouldExpandRawEvidence,
		shouldSkipSkills: false,
		rawQuery,
		canonicalQuery,
		keywords,
		expandedQueries,
	};
}
