import type { AgentResult } from '../agent/loop.js';

const EXPLICIT_MEMORY_INTENT = /(?:记住|记一下|帮我记|别忘了|记好|你记着)/;
const IMPLICIT_MEMORY_COMPENSATION_RE =
	/(?:记住|记一下|帮我记|别忘了|记好|你记着|过敏|忌口|偏好|习惯|不要排|不排|不能在|每天最多|不超过)/;
const NOT_SAVED_REPLY = '这条信息没有保存成功，请稍后重试；我不会把它当作已记住的内容。';

export function asksToSaveMemory(message: string): boolean {
	return EXPLICIT_MEMORY_INTENT.test(message);
}

export function needsMemoryCompensation(message: string): boolean {
	return IMPLICIT_MEMORY_COMPENSATION_RE.test(message);
}

export function verifiedMemoryReply(result: AgentResult): AgentResult {
	if (result.toolTrace.some((entry) => entry.name === 'write_memory' && entry.ok)) return result;
	return { ...result, reply: NOT_SAVED_REPLY };
}
