/**
 * 五期｜每日待办纯函数模块（零 DB 依赖、零副作用，可穷举离线测试）。
 *
 * 设计铁律（与 shared 契约、schema.sql、init-schema.ts 一致）：
 * - 每日任务（recurrence === 'daily'）的 `completed` 是**派生只读量**：
 *   DB 的 tasks.completed 列对每日任务**恒为 false、永不写入**，完成真相只存在于
 *   task_completions 表（一行 = 某任务在某个北京时间日打过一次勾）。
 * - 一次性任务（recurrence === 'once'）沿用既有语义：completed 列即权威，打勾永久消失。
 * - 日界（「今天」是哪一天）一律以北京时间为准，唯一真相源是 beijing.ts；本模块**不自行判定今天**
 *   （computeStreak 的 today 由调用方用 todayBeijing() 求得后传入），也**不新造日期函数**、
 *   不用 new Date().getDate() 本地时区、不用裸 UTC 判定日界。
 */
import { todayBeijing } from './beijing.js';

const DAY_MS = 24 * 3600 * 1000;

/**
 * streak 计算的历史窗口上限（天）。
 * 使计算成本与完成历史总长解耦：调用方（repo.ts）据此在 SQL 里只取回近 STREAK_WINDOW_DAYS 天的
 * task_completions 行，computeStreak 再在这段有界历史上求连续打卡数。连续打卡超过该窗口的用户，
 * streak 显示值封顶在窗口内可计的范围（历史数据本身完整保留、不丢失）。
 */
export const STREAK_WINDOW_DAYS = 400;

/** 是否每日任务。仅 recurrence === 'daily' 为 true；'once' 与 undefined（旧数据）均为 false。 */
export function isDaily(task: { recurrence?: string }): boolean {
	return task.recurrence === 'daily';
}

/**
 * 求某北京日期字符串的前一天（'YYYY-MM-DD' → 'YYYY-MM-DD'）。
 * 纯日历运算：把 day 解析为该北京日正午（+08:00 偏移，非 UTC）对应的毫秒，减一天后仍交由
 * beijing.ts 的 todayBeijing 归一，与全仓「今天」口径完全一致。UTC 无夏令时，DAY_MS 恒为一天，
 * 用正午为基准可彻底规避任何午夜边界问题，跨月跨年正确。
 */
function prevBeijingDay(day: string): string {
	const noonMs = Date.parse(`${day}T12:00:00+08:00`);
	return todayBeijing(noonMs - DAY_MS);
}

/**
 * 计算某每日任务的连续打卡天数（streak）。纯函数：入参 days 可无序、可含重复，内部先规范化。
 *
 * 语义（与 shared 契约逐字一致，设 today = todayBeijing()）：
 * - 若 today ∈ days：streak = 以 today 为终点向前数的最长连续日数（对应 doneToday = true）。
 * - 否则若 today 的前一天 ∈ days：streak = 以「前一天」为终点向前数的最长连续日数
 *   （**宽限态**：今天还没打卡，但连续记录尚未断，对应 doneToday = false）。
 * - 否则：streak = 0。
 * 「连续」= 日历日严格相邻（相差正好 1 天），日界按北京时间。
 *
 * @param days  该任务的完成日期数组（'YYYY-MM-DD'，来自 task_completions.day）
 * @param today 今日北京时间日期字符串（调用方用 beijing.ts 的 todayBeijing() 求得后传入）
 */
export function computeStreak(days: string[], today: string): number {
	// 规范化：Set 天然去重；随后以「从锚点逐日向前探测」求连续长度，故无需排序、不受入参顺序影响。
	const done = new Set(days);

	// 选定锚点：优先今天；今天没打则回退到昨天（宽限态）；昨天也没有则连续记录已断。
	let anchor: string;
	if (done.has(today)) {
		anchor = today;
	} else {
		const yesterday = prevBeijingDay(today);
		if (!done.has(yesterday)) {
			return 0;
		}
		anchor = yesterday;
	}

	// 从锚点逐日向前数，直到遇到缺口（严格相邻才算连续）。
	let streak = 0;
	let cursor = anchor;
	while (done.has(cursor)) {
		streak += 1;
		cursor = prevBeijingDay(cursor);
	}
	return streak;
}
