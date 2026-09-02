/**
 * 北京时间（UTC+8）日期助手（四期收尾修复轮 C4）。
 * 服务端统一以北京时间为「今天」基准，避免模型提示词与确定性统计（逾期/今日/近 7 日）
 * 用服务器 UTC 日期导致跨零点差一天。实现从 ai/prompts.ts 搬来并收口为单一真相源，
 * prompts.ts 改为调用本模块（不再各自 new Date 复制逻辑）。
 */

const DAY_MS = 24 * 3600 * 1000;
const BEIJING_OFFSET_MS = 8 * 3600 * 1000;

export interface BeijingNowParts {
	/** 今天（北京时间）YYYY-MM-DD */
	today: string;
	/** 明天（北京时间）YYYY-MM-DD */
	tomorrow: string;
	/** 今天星期几的索引：0=周日 … 6=周六（北京时间，用 getUTCDay 读避免服务器时区干扰） */
	weekdayIndex: number;
}

/**
 * 当前北京时间的今天/明天日期与星期索引。
 * nowMs 可注入（默认 Date.now()），便于测试固定时刻验证跨零点边界。
 */
export function beijingNowParts(nowMs: number = Date.now()): BeijingNowParts {
	const beijing = new Date(nowMs + BEIJING_OFFSET_MS);
	const today = beijing.toISOString().slice(0, 10);
	const tomorrow = new Date(nowMs + BEIJING_OFFSET_MS + DAY_MS).toISOString().slice(0, 10);
	return { today, tomorrow, weekdayIndex: beijing.getUTCDay() };
}

/** 当前北京时间的今天日期 YYYY-MM-DD（nowMs 可注入，默认 Date.now()） */
export function todayBeijing(nowMs: number = Date.now()): string {
	return beijingNowParts(nowMs).today;
}
