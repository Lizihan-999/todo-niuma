import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface AgentSkill {
	id: string;
	name: string;
	description: string;
	triggers: string[];
	recommendedTools: string[];
	sopPrompt: string;
	extended?: boolean;
}

export interface AgentSkillSummary {
	id: string;
	name: string;
	description: string;
	triggers: string[];
	recommendedTools: string[];
}

const EMBEDDED_CORE_SKILLS: readonly AgentSkill[] = [
	{
		id: "daily-focus-triage",
		name: "今日三件事聚焦教练",
		description:
			"从待办清单中筛选今天最关键的三件事，降低决策负担并给出最小启动动作。",
		triggers: [
			"今天做什么",
			"今日重点",
			"最重要的三件",
			"先做哪一个",
			"事情太多",
			"排个优先级",
		],
		recommendedTools: ["list_tasks", "read_memory"],
		sopPrompt: [
			"【Skill SOP：今日三件事聚焦】",
			"1. 先调用 list_tasks(completed=false) 获取全部未完成任务，必要时调用 read_memory 查看时间或精力偏好。",
			"2. 优先挑选：① 已逾期/今日到期；② 影响核心目标推进；③ 今日可完成的最小闭环。",
			"3. 严格只推荐最多 3 项核心任务，避免继续制造焦虑；每项给出 10 分钟内可启动的第一步。",
		].join("\n"),
	},
	{
		id: "goal-decomposition-coach",
		name: "目标拆解与防冲突教练",
		description:
			"把模糊愿景转化为可执行步骤，检查已有待办冲突并守住截止日期与时间预算边界。",
		triggers: [
			"拆解目标",
			"怎么做计划",
			"目标规划",
			"不知道从哪开始",
			"制定计划",
		],
		recommendedTools: ["list_tasks", "search_knowledge", "read_memory"],
		sopPrompt: [
			"【Skill SOP：目标拆解教练】",
			"1. 先查 list_tasks 与 read_memory，识别已有相似任务及主人每周/每日可用时间约束。",
			"2. 若用户未给出明确年月日，严禁自行编造具体截止日期，提示用户在界面确认或补充目标日期。",
			"3. 每个阶段控制在 2~4 个具体可执行动作，避免创建重复或空泛的任务。",
		].join("\n"),
	},
	{
		id: "schedule-replan-advisor",
		name: "延期诊断与动态重排顾问",
		description:
			"针对拖延、任务过大或突发打断进行归因，保留已完成进度并重排剩余行动。",
		triggers: [
			"完不成",
			"延期了",
			"卡住了",
			"推迟",
			"重新安排",
			"计划赶不上变化",
			"重排",
		],
		recommendedTools: [
			"list_tasks",
			"list_plans",
			"diagnose_plan",
			"replan_goal_plan",
			"update_task",
			"read_memory",
			"write_memory",
		],
		sopPrompt: [
			"【Skill SOP：延期诊断与重排】",
			"1. 先共情接住受挫情绪，不指责，先查 list_tasks(completed=false) 了解当前逾期与存量任务；如关联目标计划，调用 list_plans 与 diagnose_plan 查看进度。",
			'2. 帮助识别真正卡点（任务太大 / 前置阻塞 / 时间冲突 / 精力不足 / 目标不清），必要时把有效规律记入 write_memory(kind="observation")。',
			"3. 针对少量任务顺延直接调用 update_task 调整截止日期或降级优先级；针对整份目标计划延期，调用 replan_goal_plan 生成动态重排草稿卡供主人审核，并建议把过大任务拆成 ≤30 分钟的最小下一步。",
		].join("\n"),
	},
	{
		id: "weekly-review-retrospective",
		name: "每周复盘与习惯沉淀教练",
		description:
			"基于真实完成记录与阻塞原因梳理一周得失，提炼可复用经验并定下周关键动作。",
		triggers: [
			"周复盘",
			"总结这周",
			"复盘一下",
			"这周完成得怎么样",
			"每周总结",
		],
		recommendedTools: ["list_tasks", "read_memory", "write_memory"],
		sopPrompt: [
			"【Skill SOP：每周复盘】",
			"1. 先查 list_tasks 与 read_memory，基于真实完成数、每日连击与未完成记录作答，绝不编造完成量。",
			"2. 按「本周亮点 → 阻塞与偏差归因 → 下周最关键 3 件事」三段简明输出。",
			'3. 提炼出一条长期规律后，主动调用 write_memory(kind="recap") 沉淀复盘结论。',
		].join("\n"),
	},
];

const EMBEDDED_EXTENDED_SKILLS: readonly AgentSkill[] = [
	{
		id: "blocker-diagnosis-coach",
		name: "计划阻塞诊断与卡点归因教练",
		description:
			"诊断目标计划推进风险与任务卡点，记录阻塞原因并给出最小拆步方案。",
		triggers: [
			"诊断计划",
			"推进不下去了",
			"卡点记录",
			"为什么总拖延",
			"阻塞原因",
		],
		recommendedTools: [
			"list_tasks",
			"list_plans",
			"diagnose_plan",
			"record_blocker",
		],
		extended: true,
		sopPrompt: [
			"【Skill SOP：计划阻塞诊断】",
			"1. 先调用 list_tasks、list_plans 获取真实任务与目标计划 runId，再调用 diagnose_plan 获取完成率、逾期项及既有阻塞日志。",
			"2. 对明确卡住的未完成任务调用 record_blocker 记录原因码（too_big/blocked/time_conflict/low_energy/unclear/other）。",
			"3. 针对高频卡点给出 ≤20 分钟的最小下一步，避免空泛说教。",
		].join("\n"),
	},
	{
		id: "memory-constraint-curator",
		name: "个人硬约束与偏好梳理教练",
		description:
			"协助梳理、核查并更新主人的时间上限、日程禁区与过敏/偏好等长期记忆约束。",
		triggers: [
			"整理约束",
			"清理记忆",
			"偏好更新",
			"规则冲突",
			"改一下时间限制",
		],
		recommendedTools: ["read_memory", "write_memory", "delete_memory"],
		extended: true,
		sopPrompt: [
			"【Skill SOP：个人硬约束梳理】",
			"1. 始终先调用 read_memory 查询当前有效记忆，核对是否存在冲突或过期约束。",
			"2. 更新矛盾约束时调用 write_memory 写入最新规则，确保旧规则被自动替代；确定不再需要的旧条目标记删除（delete_memory）。",
			"3. 按「当前有效硬约束 / 一般偏好 / 已清理过期项」简洁汇报结果。",
		].join("\n"),
	},
	{
		id: "todo-planning-architect",
		name: "交互式待办规划与排期架构师",
		description:
			"面向中长期目标与复杂排期诉求，执行“存量负载核查 → 模糊目标反问澄清 → 硬约束校验 → 生成待审核阶段草稿卡或动态重排”完整规划闭环。",
		triggers: [
			"交互式规划",
			"帮我规划",
			"做个规划",
			"待办规划",
			"排期方案",
			"阶段计划",
			"学习计划",
			"备考计划",
			"项目排期",
		],
		recommendedTools: [
			"list_tasks",
			"read_memory",
			"search_knowledge",
			"propose_goal_plan",
			"list_plans",
			"diagnose_plan",
			"replan_goal_plan",
			"update_task",
			"create_task",
		],
		extended: true,
		sopPrompt: [
			"【Skill SOP：交互式待办规划与排期架构师】",
			"1. 盘点现状与硬约束：先并行调用 list_tasks(completed=false) 与 read_memory，掌握主人当前未完成任务负载、禁排日、单日任务上限及精力偏好；若涉及知识库资料则调用 search_knowledge。",
			"2. 模糊度门禁（先澄清、不盲编）：若目标缺少大致周期、每周可投入时段或当前基础，本轮禁止直接调用 propose_goal_plan，先用 1~2 个精炼问题反问澄清；未明确给出年月日时严禁自行编造 targetDate。",
			"3. 结构化草稿生成：当目标与时间预算已清晰时，调用 propose_goal_plan(goal, targetDate?) 生成 awaiting_approval 阶段草稿卡供主人审核确认（本地无云库模式则先展示阶段草案待确认后调用 create_task）。",
			"4. 改期与重排分流：修改 1~3 条现有任务直接调用 update_task；既有目标计划整体延期则经 list_plans/diagnose_plan 定位后调用 replan_goal_plan。",
		].join("\n"),
	},
];

function resolveSkillsDir(): string | null {
	const candidates = [
		fileURLToPath(new URL("../../skills", import.meta.url)),
		path.join(process.cwd(), "skills"),
		path.join(process.cwd(), "backend", "skills"),
	];
	for (const dir of candidates) {
		try {
			if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
		} catch {
			// Ignore probe failure and try next candidate
		}
	}
	return null;
}

function parseSkillMarkdown(raw: string, fallback: AgentSkill): AgentSkill {
	const normalized = raw.replace(/\r\n/g, "\n");
	if (!normalized.startsWith("---\n")) return fallback;
	const endIdx = normalized.indexOf("\n---\n", 4);
	if (endIdx < 0) return fallback;
	const frontmatter = normalized.slice(4, endIdx);
	const body = normalized.slice(endIdx + 5).trim();

	let name = fallback.name;
	let description = fallback.description;
	const triggers: string[] = [];
	const recommendedTools: string[] = [];
	let currentArray: string[] | null = null;

	for (const line of frontmatter.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		if (trimmed.startsWith("- ") && currentArray) {
			currentArray.push(trimmed.slice(2).trim());
			continue;
		}
		currentArray = null;
		const colonIdx = trimmed.indexOf(":");
		if (colonIdx < 0) continue;
		const key = trimmed.slice(0, colonIdx).trim();
		const val = trimmed.slice(colonIdx + 1).trim();
		if (key === "name" && val) name = val;
		else if (key === "description" && val) description = val;
		else if (key === "triggers") currentArray = triggers;
		else if (key === "recommendedTools") currentArray = recommendedTools;
	}

	return {
		...fallback,
		name,
		description,
		triggers: triggers.length > 0 ? triggers : fallback.triggers,
		recommendedTools:
			recommendedTools.length > 0
				? recommendedTools
				: fallback.recommendedTools,
		sopPrompt: body || fallback.sopPrompt,
	};
}

function loadSkills(): AgentSkill[] {
	const dir = resolveSkillsDir();
	const allEmbedded = [...EMBEDDED_CORE_SKILLS, ...EMBEDDED_EXTENDED_SKILLS];
	if (!dir) return allEmbedded;
	const byId = new Map<string, AgentSkill>();
	for (const embedded of allEmbedded) {
		const filePath = path.join(dir, embedded.id, "SKILL.md");
		try {
			const content = fs.readFileSync(filePath, "utf8");
			byId.set(embedded.id, parseSkillMarkdown(content, embedded));
		} catch {
			byId.set(embedded.id, embedded);
		}
	}
	// 动态扫描 skills/*/SKILL.md，允许无需硬编码即可新增磁盘技能包
	try {
		const entries = fs.readdirSync(dir, { withFileTypes: true });
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			if (!entry.isDirectory() || byId.has(entry.name)) continue;
			const filePath = path.join(dir, entry.name, "SKILL.md");
			try {
				const content = fs.readFileSync(filePath, "utf8");
				const stub: AgentSkill = {
					id: entry.name,
					name: entry.name,
					description: "",
					triggers: [],
					recommendedTools: [],
					sopPrompt: "",
					extended: true,
				};
				const parsed = parseSkillMarkdown(content, stub);
				if (parsed.description && parsed.sopPrompt) {
					byId.set(entry.name, parsed);
				}
			} catch {
				// Ignore unreadable custom skill file
			}
		}
	} catch {
		// Ignore directory scan failure
	}
	return [...byId.values()];
}

const SKILLS: readonly AgentSkill[] = loadSkills();
const CORE_SKILLS: readonly AgentSkill[] = SKILLS.filter((s) => !s.extended);

function toSummary(s: AgentSkill): AgentSkillSummary {
	return {
		id: s.id,
		name: s.name,
		description: s.description,
		triggers: s.triggers,
		recommendedTools: s.recommendedTools,
	};
}

/**
 * 默认暴露全部已注册 Skill（绝不因旧测试计数断言隐藏新增技能）；
 * 仅在显式传入 `{ includeExtended: false }` 时过滤出 4 个基础 Skill。
 */
export function listSkillCatalog(opts?: {
	includeExtended?: boolean;
}): AgentSkillSummary[] {
	const includeExtended = opts?.includeExtended !== false;
	const source = includeExtended ? SKILLS : CORE_SKILLS;
	return source.map(toSummary);
}

export function listAllSkills(): AgentSkillSummary[] {
	return SKILLS.map(toSummary);
}

export function getSkillById(id: string): AgentSkill | undefined {
	return SKILLS.find((s) => s.id === id);
}

/** 轻量级 Skill 目录摘要：仅占极少 Token，供模型按需调用 activate_skill 展开完整 SOP */
export function buildSkillCatalogPrompt(opts?: {
	includeExtended?: boolean;
}): string {
	const includeExtended = opts?.includeExtended !== false;
	const source = includeExtended ? SKILLS : CORE_SKILLS;
	const lines = source.map((s) => `- ${s.id}（${s.name}）：${s.description}`);
	return `【可用技能目录（需要深度流程指导时可调用 activate_skill 工具加载完整 SOP）】\n${lines.join("\n")}`;
}

function hanBigrams(text: string): Set<string> {
	const set = new Set<string>();
	const runs = text.match(/[\p{Script=Han}]+/gu) ?? [];
	for (const run of runs) {
		if (run.length === 1) continue;
		for (let i = 0; i + 2 <= run.length; i += 1) {
			set.add(run.slice(i, i + 2));
		}
	}
	return set;
}

const MIN_BIGRAM_MATCH_THRESHOLD = 0.45;

/**
 * 确定性技能意图匹配：
 * 1. triggers 精确子串命中得 1.0（保底既有精确用例）；
 * 2. 否则计算消息与 triggers+description 的归一化 Han bigram 重合度，>= 0.45 才激活（防闲聊误触发）。
 */
export function matchSkillByIntent(message: string): AgentSkill | undefined {
	const normalized = message.trim();
	if (!normalized) return undefined;

	for (const skill of SKILLS) {
		if (skill.triggers.some((t) => normalized.includes(t))) {
			return skill;
		}
	}

	const msgGrams = hanBigrams(normalized);
	if (msgGrams.size < 2) return undefined;

	let bestSkill: AgentSkill | undefined;
	let bestScore = 0;
	for (const skill of SKILLS) {
		const targetGrams = hanBigrams(
			`${skill.triggers.join(" ")} ${skill.description}`,
		);
		if (targetGrams.size === 0) continue;
		let overlap = 0;
		for (const g of msgGrams) {
			if (targetGrams.has(g)) overlap += 1;
		}
		const score = overlap / msgGrams.size;
		if (score >= MIN_BIGRAM_MATCH_THRESHOLD && score > bestScore) {
			bestScore = score;
			bestSkill = skill;
		}
	}
	return bestSkill;
}
