import type { Priority, Recurrence, Tag } from '@todo/shared';

export const PRIORITIES: readonly Priority[] = ['low', 'medium', 'high'];
export const RECURRENCES: readonly Recurrence[] = ['once', 'daily'];
const DUE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 字符串字段长度上限，超限返回 400 */
export const TITLE_MAX_LENGTH = 200;
export const DESCRIPTION_MAX_LENGTH = 2000;
export const TAG_NAME_MAX_LENGTH = 30;
export const TAG_COLOR_MAX_LENGTH = 20;

/** 各校验函数：合法返回 null，非法返回错误信息字符串。 */

export function checkTitle(title: unknown): string | null {
	if (typeof title !== 'string' || title.trim() === '') {
		return 'title must be a non-empty string';
	}
	if (title.length > TITLE_MAX_LENGTH) {
		return `title must be at most ${TITLE_MAX_LENGTH} characters`;
	}
	return null;
}

export function checkPriority(priority: unknown): string | null {
	if (typeof priority !== 'string' || !PRIORITIES.includes(priority as Priority)) {
		return `priority must be one of ${PRIORITIES.map((p) => `'${p}'`).join(' | ')}`;
	}
	return null;
}

export function checkRecurrence(recurrence: unknown): string | null {
	if (typeof recurrence !== 'string' || !RECURRENCES.includes(recurrence as Recurrence)) {
		return `recurrence must be one of ${RECURRENCES.map((r) => `'${r}'`).join(' | ')}`;
	}
	return null;
}

export function checkDueDate(dueDate: unknown): string | null {
	if (typeof dueDate !== 'string' || !DUE_DATE_RE.test(dueDate)) {
		return "dueDate must be a string matching 'YYYY-MM-DD'";
	}
	// 正则只保证格式，这里用 Date 构造回验分量，拦截 2026-02-30 这类不存在的日期
	const [year, month, day] = dueDate.split('-').map(Number);
	const rebuilt = new Date(year, month - 1, day);
	if (
		rebuilt.getFullYear() !== year ||
		rebuilt.getMonth() !== month - 1 ||
		rebuilt.getDate() !== day
	) {
		return `dueDate is not a real calendar date: ${dueDate}`;
	}
	return null;
}

export function checkTagIds(tagIds: unknown, tags: Tag[]): string | null {
	if (!Array.isArray(tagIds) || tagIds.some((id) => typeof id !== 'string')) {
		return 'tagIds must be an array of tag id strings';
	}
	const known = new Set(tags.map((tag) => tag.id));
	const missing = tagIds.find((id) => !known.has(id));
	if (missing !== undefined) {
		return `tagIds contains unknown tag id: ${String(missing)}`;
	}
	return null;
}

export function checkDescription(description: unknown): string | null {
	if (typeof description !== 'string') {
		return 'description must be a string';
	}
	if (description.length > DESCRIPTION_MAX_LENGTH) {
		return `description must be at most ${DESCRIPTION_MAX_LENGTH} characters`;
	}
	return null;
}

export function checkTagName(name: unknown): string | null {
	if (typeof name !== 'string' || name.trim() === '') {
		return 'name must be a non-empty string';
	}
	if (name.length > TAG_NAME_MAX_LENGTH) {
		return `name must be at most ${TAG_NAME_MAX_LENGTH} characters`;
	}
	return null;
}

export function checkTagColor(color: unknown): string | null {
	if (typeof color !== 'string' || color.trim() === '') {
		return 'color must be a non-empty string';
	}
	if (color.length > TAG_COLOR_MAX_LENGTH) {
		return `color must be at most ${TAG_COLOR_MAX_LENGTH} characters`;
	}
	return null;
}

/** 收集多个校验错误，返回合并后的错误信息；全部合法返回 null。 */
export function combineErrors(errors: Array<string | null>): string | null {
	const messages = errors.filter((e): e is string => e !== null);
	return messages.length > 0 ? messages.join('; ') : null;
}
