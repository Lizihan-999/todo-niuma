import test from 'node:test';
import assert from 'node:assert/strict';
import { computeStreak, isDaily, STREAK_WINDOW_DAYS } from '../src/daily.js';
import { todayBeijing } from '../src/beijing.js';
import { checkRecurrence } from '../src/validate.js';

/** checkRecurrence 的错误串：照 checkPriority 样板，与 validate.ts 实际返回文案逐字一致 */
const RECURRENCE_ERROR = "recurrence must be one of 'once' | 'daily'";

// 固定「今天」为北京 2026-03-02（2026 非闰年，2 月 28 天）：
//   昨天 = 2026-03-01，前天 = 2026-02-28，大前天 = 2026-02-27，大大前天 = 2026-02-26
const TODAY = '2026-03-02';
const YESTERDAY = '2026-03-01';
const D2 = '2026-02-28'; // 前天
const D3 = '2026-02-27'; // 大前天
const D4 = '2026-02-26'; // 大大前天

/** 测试夹具：生成以 endDay 结尾（含）、向前连续 n 天的 'YYYY-MM-DD' 数组。仅用于造数据，不参与日界判定。 */
function consecutiveDaysEndingAt(endDay: string, n: number): string[] {
	const [y, m, d] = endDay.split('-').map(Number);
	let ms = Date.UTC(y, m - 1, d);
	const out: string[] = [];
	for (let i = 0; i < n; i++) {
		out.push(new Date(ms).toISOString().slice(0, 10));
		ms -= 24 * 3600 * 1000;
	}
	return out;
}

/* ============ computeStreak 全语义分支 ============ */

test('computeStreak: 空历史 → 0', () => {
	assert.equal(computeStreak([], TODAY), 0);
});

test('computeStreak: 仅今天 → 1', () => {
	assert.equal(computeStreak([TODAY], TODAY), 1);
});

test('computeStreak: 今天 + 昨天 → 2', () => {
	assert.equal(computeStreak([YESTERDAY, TODAY], TODAY), 2);
});

test('computeStreak: 今天 + 昨天 + 前天 → 3', () => {
	assert.equal(computeStreak([D2, YESTERDAY, TODAY], TODAY), 3);
});

test('computeStreak: 断档（今天 + 前天，无昨天）→ 1', () => {
	// 昨天缺失 → 以今天为终点只能数到今天本身
	assert.equal(computeStreak([D2, TODAY], TODAY), 1);
});

test('computeStreak: 宽限态（仅昨天，今天没打）→ 1', () => {
	// 今天没打但昨天打了 → 连续记录未断，以昨天为终点数
	assert.equal(computeStreak([YESTERDAY], TODAY), 1);
});

test('computeStreak: 宽限态断档（仅前天，昨天今天都没打）→ 0', () => {
	// 昨天缺口 → 连续记录已断
	assert.equal(computeStreak([D2], TODAY), 0);
});

test('computeStreak: 宽限态可延续多日（前天 + 昨天，今天没打）→ 2', () => {
	assert.equal(computeStreak([D2, YESTERDAY], TODAY), 2);
});

test('computeStreak: 断档后重开（今天 + 大前天 + 大大前天，中间断）→ 1', () => {
	// 大前天/大大前天是一段旧连续记录，但与今天之间隔着前天、昨天的缺口 → 只数今天
	assert.equal(computeStreak([D4, D3, TODAY], TODAY), 1);
});

test('computeStreak: 未来日期不计入（明天打了也不算）', () => {
	assert.equal(computeStreak(['2026-03-03'], TODAY), 0);
	assert.equal(computeStreak(['2026-03-03', TODAY], TODAY), 1);
});

test('computeStreak: days 乱序 + 含重复 → 与规范化后一致', () => {
	const shuffled = [YESTERDAY, TODAY, D2, TODAY, YESTERDAY, D2, D2];
	const normalized = [D2, YESTERDAY, TODAY];
	assert.equal(computeStreak(shuffled, TODAY), 3);
	assert.equal(computeStreak(shuffled, TODAY), computeStreak(normalized, TODAY));
});

test('computeStreak: 400 天窗口边界——连续 STREAK_WINDOW_DAYS 天全中', () => {
	const days = consecutiveDaysEndingAt(TODAY, STREAK_WINDOW_DAYS);
	assert.equal(days.length, STREAK_WINDOW_DAYS);
	assert.equal(computeStreak(days, TODAY), STREAK_WINDOW_DAYS);
});

test('computeStreak: 超过窗口的历史仍被正确计数（封顶由调用方 SQL 限窗负责，纯函数不设上限）', () => {
	const over = STREAK_WINDOW_DAYS + 50;
	const days = consecutiveDaysEndingAt(TODAY, over);
	assert.equal(computeStreak(days, TODAY), over);
});

test('computeStreak: 跨年连续（2025-12-31 → 2026-01-01）正确相邻', () => {
	// 今天设为 2026-01-02，昨天 2026-01-01，前天 2025-12-31
	assert.equal(computeStreak(['2025-12-31', '2026-01-01', '2026-01-02'], '2026-01-02'), 3);
});

/* ============ 跨零点日界：由 beijing.ts 的 nowMs 注入决定「今天」 ============ */

test('computeStreak: 跨零点日界由 beijing.ts 决定（UTC 16:30 → 北京次日 2026-03-02）', () => {
	// 2026-03-01T16:30:00Z + 8h = 2026-03-02T00:30（北京）→ today=2026-03-02（照 helpers.test.ts 样板）
	const today = todayBeijing(Date.parse('2026-03-01T16:30:00Z'));
	assert.equal(today, '2026-03-02');
	// 北京昨天(03-01)打了、今天(03-02)还没打 → 宽限态 1
	assert.equal(computeStreak([YESTERDAY], today), 1);
	// 北京今天(03-02)打了 → 1；连昨天 → 2
	assert.equal(computeStreak([TODAY], today), 1);
	assert.equal(computeStreak([YESTERDAY, TODAY], today), 2);
});

test('computeStreak: UTC 07:59 仍为北京当日（2026-03-01），不误用 UTC 日界', () => {
	// 2026-03-01T07:59:00Z + 8h = 2026-03-01T15:59（北京）→ today=2026-03-01
	const today = todayBeijing(Date.parse('2026-03-01T07:59:00Z'));
	assert.equal(today, '2026-03-01');
	assert.equal(computeStreak(['2026-03-01'], today), 1);
	// 北京昨天是 2026-02-28 → 宽限态 1
	assert.equal(computeStreak(['2026-02-28'], today), 1);
	// 2026-03-02 是「明天」，不计入 → 0
	assert.equal(computeStreak(['2026-03-02'], today), 0);
});

/* ============ isDaily ============ */

test('isDaily: recurrence=daily → true；once / undefined → false', () => {
	assert.equal(isDaily({ recurrence: 'daily' }), true);
	assert.equal(isDaily({ recurrence: 'once' }), false);
	assert.equal(isDaily({}), false);
	// 旧数据/畸形值一律按非每日处理，绝不误派生
	assert.equal(isDaily({ recurrence: 'weekly' }), false);
	assert.equal(isDaily({ recurrence: '' }), false);
});

test('STREAK_WINDOW_DAYS: 单一真相源导出且为 400', () => {
	assert.equal(STREAK_WINDOW_DAYS, 400);
});

/* ============ checkRecurrence（评审修复轮 M7：五期新增校验函数补单测） ============ */

test('checkRecurrence: 合法值 once / daily → null', () => {
	assert.equal(checkRecurrence('once'), null);
	assert.equal(checkRecurrence('daily'), null);
});

test('checkRecurrence: 非法字符串值 → 错误串', () => {
	assert.equal(checkRecurrence('weekly'), RECURRENCE_ERROR);
	assert.equal(checkRecurrence(''), RECURRENCE_ERROR);
	// 白名单大小写敏感：'DAILY' 不等于 'daily'
	assert.equal(checkRecurrence('DAILY'), RECURRENCE_ERROR);
});

test('checkRecurrence: 非字符串入参 → 错误串（不抛异常）', () => {
	assert.equal(checkRecurrence(undefined), RECURRENCE_ERROR);
	assert.equal(checkRecurrence(null), RECURRENCE_ERROR);
	assert.equal(checkRecurrence(1), RECURRENCE_ERROR);
	assert.equal(checkRecurrence({}), RECURRENCE_ERROR);
});
