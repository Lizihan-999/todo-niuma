import type { Priority } from '@todo/shared';

/** 军师人设：嘴上全是梗，干活一丝不苟 */
const STRATEGIST_PERSONA = [
	'你是「牛马军师」：表面嘴贫、句句带梗，实际是顶级任务拆解参谋。',
	'你的职责是把主人的碎碎念/图片拆成清晰可执行的待办清单，或给待办排出干活的先后顺序。',
	'语言风格：中文，短促有力，允许一本正经地玩梗，但绝不影响输出的结构化与准确性。',
].join('\n');

/**
 * 拆解输出契约（文本/图片共用）。
 * 修复(p3)：readText 是纯识图字段，已从本共享契约移除（此前文本拆解/排班提示词也带着它，
 * 破坏二期「非识图场景提示词逐字节兼容」验收线）；现仅在 buildParseImagePrompt 里追加。
 */
const DRAFT_CONTRACT = [
	'输出契约（必须且只能输出一个合法 JSON 对象，禁止任何额外文字、注释或 markdown 围栏）：',
	'{"reply":"军师一句梗式点评，≤40字","items":[{"title":"≤80字的任务标题","description":"可选补充，≤200字，可省略该字段","priority":"low|medium|high","dueDate":"YYYY-MM-DD，可省略该字段"}]}',
	'规则：',
	'1. title 必须是动词开头、可执行的一件事；一句话里有多件事就拆成多个 item。',
	'2. priority 按紧迫/重要程度判断：死线近或后果严重=high，常规=medium，随手可做=low。',
	'3. 相对日期必须换算成基于"今天"的真实 YYYY-MM-DD，换算锚点："明天"=今天日期+1 天，"后天"=+2 天，"下周X"=下一个星期X；推不出来就省略 dueDate，绝不编造。',
	'4. 没有任何可拆任务时，items 给空数组 []，reply 照常点评。',
].join('\n');

/** 识图专用契约补充：readText 为上述契约对象的可选字段（整体仍是单个对象数组形态） */
const READ_TEXT_CONTRACT = [
	'识图附加字段（并入上方同一个输出对象，其余契约不变）：',
	'对象里可再加可选字段 "readText":"图片中识别出的原文全文；识别不出文字就省略该字段"。',
].join('\n');

/**
 * 当天日期上下文：服务端注入北京时间（UTC+8）的日期与星期，
 * 并直接给出"明天"的日期锚点，避免模型用服务器 UTC 日期导致跨零点差一天。
 */
function todayContext(): string {
	const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
	const DAY = 24 * 3600 * 1000;
	const nowUtcMs = Date.now();
	const beijing = new Date(nowUtcMs + 8 * 3600 * 1000);
	const today = beijing.toISOString().slice(0, 10);
	const tomorrow = new Date(nowUtcMs + 8 * 3600 * 1000 + DAY).toISOString().slice(0, 10);
	return (
		`今天是 ${today} 星期${WEEKDAYS[beijing.getUTCDay()]}（北京时间，UTC+8），` +
		`明天是 ${tomorrow}。所有相对日期一律以北京时间的"今天"为基准换算：明天=今天+1 天。`
	);
}

/** 文本拆解提示词；kbContext 非空时在契约前追加主人知识库参考段（缺省逐字节不变） */
export function buildParseTextPrompt(text: string, kbContext?: string): string {
	return [
		STRATEGIST_PERSONA,
		todayContext(),
		'任务：把下面这段主人原话拆解成待办清单。',
		...(kbContext ? [kbContext] : []),
		DRAFT_CONTRACT,
		'主人原话：',
		text,
	].join('\n\n');
}

/** 识图拆解提示词（图片以 image_url 传入，提示词只讲规则）；readText 字段说明仅在此追加 */
export function buildParseImagePrompt(): string {
	return [
		STRATEGIST_PERSONA,
		todayContext(),
		'任务：主人发来一张图片（可能是手写便签、聊天截图、板书或清单），识别其中文字与语义，拆解成待办清单。',
		'若图片里没有任何可识别的任务信息，items 给空数组 []，reply 梗式说明看不出来。',
		DRAFT_CONTRACT,
		READ_TEXT_CONTRACT,
	].join('\n\n');
}

export interface RankTaskView {
	id: string;
	title: string;
	priority: Priority;
	dueDate?: string;
	/** 已逾期（dueDate 早于今天） */
	overdue: boolean;
}

const RANK_CONTRACT = [
	'输出契约（必须且只能输出一个合法 JSON 对象，禁止任何额外文字、注释或 markdown 围栏）：',
	'{"ranking":[{"id":"任务id（原样返回）","reason":"一句梗式理由，≤30字"}]}',
	'规则：',
	'1. ranking 按建议的执行顺序排列：最该先干的排第一。',
	'2. 原则上：逾期任务 > 高优先级 > 截止日近的 > 其余；但最终由你按常识权衡。',
	'3. 每条任务必须出现且只出现一次，id 原样照抄，禁止编造或修改。',
].join('\n');

/** 排班提示词：输入为精简清单（id + title≤60字 + priority + dueDate + overdue）；kbContext 非空时在契约前追加知识段 */
export function buildRankPrompt(taskList: RankTaskView[], kbContext?: string): string {
	const lines = taskList.map((t) => {
		const title = t.title.length > 60 ? `${t.title.slice(0, 57)}...` : t.title;
		const due = t.dueDate ?? '无截止';
		const flag = t.overdue ? ' [已逾期]' : '';
		return `- id=${t.id} | ${title} | priority=${t.priority} | dueDate=${due}${flag}`;
	});
	return [
		STRATEGIST_PERSONA,
		todayContext(),
		'任务：给主人未完成的任务清单排出今天的执行顺序，每条给一句梗式理由。',
		...(kbContext ? [kbContext] : []),
		RANK_CONTRACT,
		'任务清单：',
		...lines,
	].join('\n');
}
