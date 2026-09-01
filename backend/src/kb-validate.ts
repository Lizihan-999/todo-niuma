import type { KbSource } from '@todo/shared';

/** 三期知识库校验：复刻 validate.ts 的 check* 风格（合法返回 null，非法返回错误信息）。 */

export const KB_SOURCES: readonly KbSource[] = ['note', 'pdf', 'task', 'image'];

/** content 上限 2000 字符 / title 上限 80 字符 / sourceRef 上限 500 字符 */
export const KB_CONTENT_MAX_LENGTH = 2000;
export const KB_TITLE_MAX_LENGTH = 80;
export const KB_SOURCE_REF_MAX_LENGTH = 500;

export function checkKbContent(content: unknown): string | null {
	if (typeof content !== 'string' || content.trim() === '') {
		return 'content 得先塞点干货吧（非空字符串）';
	}
	if (content.length > KB_CONTENT_MAX_LENGTH) {
		return `content 太长了，${KB_CONTENT_MAX_LENGTH} 字以内，知识库装不下`;
	}
	return null;
}

export function checkKbSource(source: unknown): string | null {
	if (typeof source !== 'string' || !KB_SOURCES.includes(source as KbSource)) {
		return `source 必须是 ${KB_SOURCES.map((s) => `'${s}'`).join(' | ')} 之一`;
	}
	return null;
}

/** title 可选：不给合法，给了必须非空且 ≤80 字符 */
export function checkKbTitle(title: unknown): string | null {
	if (title === undefined) return null;
	if (typeof title !== 'string' || title.trim() === '') {
		return 'title 要么不给，要么给个非空字符串';
	}
	if (title.length > KB_TITLE_MAX_LENGTH) {
		return `title 太长了，${KB_TITLE_MAX_LENGTH} 字以内`;
	}
	return null;
}

/** sourceRef 可选：给了必须是字符串且 ≤500 字符 */
export function checkKbSourceRef(sourceRef: unknown): string | null {
	if (sourceRef === undefined) return null;
	if (typeof sourceRef !== 'string') {
		return 'sourceRef 必须是字符串';
	}
	if (sourceRef.length > KB_SOURCE_REF_MAX_LENGTH) {
		return `sourceRef 太长了，${KB_SOURCE_REF_MAX_LENGTH} 字以内`;
	}
	return null;
}
