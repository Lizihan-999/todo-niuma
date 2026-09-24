import type { SSEFrame, ChatToolTrace, ChatUsage } from './types.js';

/* ---------------- 常量 ---------------- */

/**
 * done 帧最终内容为空时的前端兜底（修复轮 C9 / M3-frontend）：
 * 后端 loop.ts 已有同款 EMPTY_REPLY_FALLBACK，这里是流式路径的最后一道保险
 * （如降级/旧部署没兜住时不再渲染空气泡），文案与后端逐字一致。
 */
export const EMPTY_REPLY_FALLBACK = '军师一时语塞，没憋出话来——主人再给点线索？';

/* ---------------- FrameEvent 联合类型 ---------------- */

/**
 * processFrame 产出的纯事件：消费端（useChat composable）拿到后自行更新 ref 状态。
 * 将原 handleFrame 对 Vue ref 的直接操作转化为声明式事件，实现平台无关。
 */
export type FrameEvent =
	| { type: 'tool'; eventType: string; name: string; brief: string }
	| { type: 'delta'; text: string }
	| { type: 'done'; sessionId: string; toolTrace: ChatToolTrace[]; usage?: ChatUsage }
	| { type: 'error'; message: string; code?: string };

/* ---------------- parseSSEChunk ---------------- */

/** 手工解析 SSE 文本块为帧数组（逐字提取自 useChat.ts，纯字符串处理，无平台依赖） */
export function parseSSEChunk(buffer: string): { frames: SSEFrame[]; remaining: string } {
	const frames: SSEFrame[] = [];
	// SSE 帧以双换行分隔；修复轮 C9：兼容 CRLF 风格帧界（\r\n\r\n），代理/网关改写换行不再粘帧
	const parts = buffer.split(/\r?\n\r?\n/);
	// 最后一段可能不完整，留到下次
	const remaining = parts.pop() ?? '';
	for (const part of parts) {
		if (!part.trim()) continue;
		// 注释心跳 `: ping` 跳过
		if (part.startsWith(':')) continue;
		let event: string | undefined;
		const dataLines: string[] = [];
		for (const rawLine of part.split(/\r?\n/)) {
			// 修复轮 C9：再剥一层残留的尾部 \r（帧界正则未覆盖的孤行场景）
			const line = rawLine.replace(/\r$/, '');
			if (line.startsWith('event:')) {
				event = line.slice(6).trim();
			} else if (line.startsWith('data:')) {
				dataLines.push(line.slice(5).trimStart());
			}
			// 其余行（id: / retry: / 注释）忽略
		}
		if (dataLines.length > 0) {
			frames.push({ event, data: dataLines.join('\n') });
		}
	}
	return { frames, remaining };
}

/* ---------------- processFrame ---------------- */

/**
 * 纯函数化处理单个 SSE 帧：解析 JSON payload，返回语义事件数组。
 * 原 handleFrame（useChat.ts L212-296）的纯函数化改造——
 * 去除 Vue ref 操作和代际守卫，由消费端自行处理状态更新。
 *
 * 返回值：
 * - 空数组 = JSON 解析失败或无法识别的帧（跳过）
 * - 单元素数组 = 正常帧产出一个事件
 */
export function processFrame(frame: SSEFrame): FrameEvent[] {
	try {
		const payload = JSON.parse(frame.data) as Record<string, unknown>;

		if (frame.event === 'tool') {
			// tool_start / tool_result 事件
			return [
				{
					type: 'tool',
					eventType: (payload.type as string) ?? 'tool_start',
					name: (payload.name as string) ?? '',
					brief: (payload.brief as string) ?? '',
				},
			];
		}

		if (frame.event === 'done') {
			// 终帧：sessionId + toolTrace + usage
			const sessionId = payload.sessionId as string;
			const toolTrace = (payload.toolTrace ?? []) as ChatToolTrace[];
			const u = payload.usage as ChatUsage | undefined;
			return [{ type: 'done', sessionId, toolTrace, usage: u }];
		}

		if (frame.event === 'error') {
			// 保留后端 code，交由消费端抛结构化 ChatStreamError
			const message =
				typeof payload.error === 'string' && payload.error !== ''
					? payload.error
					: '军师翻车了';
			const code = typeof payload.code === 'string' ? payload.code : undefined;
			return [{ type: 'error', message, code }];
		}

		// 无 event 名 → delta 增量文本
		if (!frame.event && payload.delta) {
			return [{ type: 'delta', text: payload.delta as string }];
		}
	} catch {
		// JSON 解析失败：跳过该帧
	}
	return [];
}