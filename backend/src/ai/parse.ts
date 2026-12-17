import type { AiDraftTask, Priority } from '@todo/shared';
import { recordAiSignal } from '../observability.js';
import { PRIORITIES, checkDueDate, checkTitle } from '../validate.js';

export interface ParseDraftsResult {
	items: AiDraftTask[];
	/** 被丢弃条目的索引与原因（供前端军师碎碎念） */
	dropped: Array<{ index: number; reason: string }>;
	/** 图片识别原文透传（仅识图契约输出；非字符串则省略） */
	readText?: string;
}

export interface RankEntry {
	id: string;
	reason: string;
}

/** 剥掉模型偶尔不听话套上的 ```json ... ``` 围栏 */
function stripFences(raw: string): string {
	const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
	return fence ? fence[1] : raw;
}

/** 截取首个平衡的 {...} 片段（按字符串/转义状态扫描括号深度） */
function firstBalancedObject(text: string): string | null {
	const start = text.indexOf('{');
	if (start === -1) return null;
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i += 1) {
		const ch = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === '\\') escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === '{') depth += 1;
		else if (ch === '}') {
			depth -= 1;
			if (depth === 0) return text.slice(start, i + 1);
		}
	}
	return null;
}

/** 容错提取 JSON 对象：剥围栏 → 截首个平衡 {...} → JSON.parse；失败返回 null */
export function extractJSON(raw: unknown): Record<string, unknown> | null {
	if (typeof raw !== 'string' || raw.trim() === '') return null;
	const candidate = firstBalancedObject(stripFences(raw));
	if (!candidate) return null;
	try {
		const parsed: unknown = JSON.parse(candidate);
		return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/**
 * 拆解结果容错解析：逐条校验——
 * title 非空 ≤200（非法丢弃）；priority 非法转 medium；dueDate 非法丢弃（复用 validate 规则）；
 * description 非字符串时静默剔除该字段。
 */
export function parseDrafts(raw: string): ParseDraftsResult {
	const result: ParseDraftsResult = { items: [], dropped: [] };
	const { items, dropped } = result;

	const obj = extractJSON(raw);
	if (!obj && raw.trim() !== '') {
		recordAiSignal('json_parse_error');
	}
	// readText 加性透传：非字符串一律省略（文本拆解契约不输出该字段）
	if (typeof obj?.readText === 'string') result.readText = obj.readText;
	const rawItems = obj?.items;
	if (!Array.isArray(rawItems)) {
		return result;
	}

	rawItems.forEach((entry: unknown, index: number) => {
		if (typeof entry !== 'object' || entry === null) {
			dropped.push({ index, reason: '条目不是对象' });
			return;
		}
		const rec = entry as Record<string, unknown>;

		const titleError = checkTitle(rec.title);
		if (titleError) {
			dropped.push({ index, reason: `title 不合法：${titleError}` });
			return;
		}

		if (rec.dueDate !== undefined && checkDueDate(rec.dueDate)) {
			dropped.push({ index, reason: `dueDate 不是真实日期：${String(rec.dueDate)}` });
			return;
		}

		const priority: Priority = PRIORITIES.includes(rec.priority as Priority)
			? (rec.priority as Priority)
			: 'medium';

		const item: AiDraftTask = {
			title: (rec.title as string).trim(),
			priority,
		};
		if (typeof rec.description === 'string' && rec.description.trim() !== '') {
			item.description = rec.description.slice(0, 2000);
		}
		if (typeof rec.dueDate === 'string') {
			item.dueDate = rec.dueDate;
		}
		items.push(item);
	});

	return result;
}

/** 排班结果容错解析：过滤不存在的/重复的 id，reason 兜底空串截断 */
export function parseRanking(raw: string, validIds: Set<string>): RankEntry[] {
	const obj = extractJSON(raw);
	const rawRanking = obj?.ranking;
	if (!Array.isArray(rawRanking)) return [];

	const seen = new Set<string>();
	const ranking: RankEntry[] = [];
	for (const entry of rawRanking) {
		if (typeof entry !== 'object' || entry === null) continue;
		const rec = entry as Record<string, unknown>;
		if (typeof rec.id !== 'string' || !validIds.has(rec.id) || seen.has(rec.id)) continue;
		seen.add(rec.id);
		ranking.push({
			id: rec.id,
			reason: typeof rec.reason === 'string' ? rec.reason.slice(0, 100) : '',
		});
	}
	return ranking;
}
