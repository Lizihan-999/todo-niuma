import type { UsageSum } from './agent-runtime/types.js';
import { randomUUID } from 'node:crypto';
import { withRetry } from './db.js';

/** 四期陪伴型 Agent 会话/消息仓储：复刻 KbRepo 模式（tagged template 参数化、RETURNING 自检、用户隔离）。 */

type Row = Record<string, unknown>;

export type ChatRole = 'user' | 'assistant' | 'tool';

export interface ChatSession {
	id: string;
	title: string | null;
	summary: string | null;
	msgCount: number;
	lastActiveAt: string;
}

export interface ChatMessage {
	id: string;
	sessionId: string;
	role: ChatRole;
	content: string;
	/** tool_calls JSONB 原样返回（可能为 null） */
	toolCalls: unknown;
	tokensIn: number | null;
	tokensOut: number | null;
	createdAt: string;
}

/** addMessage/addMessages 的入库输入（id 由仓储生成） */
export interface MessageInput {
	role: ChatRole;
	content: string;
	toolCalls?: unknown;
	usageDetails?: UsageSum;
	tokensIn?: number;
	tokensOut?: number;
}

function toSession(row: Row): ChatSession {
	return {
		id: row.id as string,
		title: (row.title as string | null) ?? null,
		summary: (row.summary as string | null) ?? null,
		msgCount: row.msg_count as number,
		lastActiveAt: new Date(row.last_active_at as string).toISOString(),
	};
}

function toMessage(row: Row): ChatMessage {
	return {
		id: row.id as string,
		sessionId: row.session_id as string,
		role: row.role as ChatRole,
		content: row.content as string,
		toolCalls: row.tool_calls ?? null,
		tokensIn: (row.tokens_in as number | null) ?? null,
		tokensOut: (row.tokens_out as number | null) ?? null,
		createdAt: new Date(row.created_at as string).toISOString(),
	};
}

/** tool_calls 走 '$N::jsonb' 参数化（对象序列化为 JSON 文本，不做字符串拼接注入） */
function jsonbParam(value: unknown): string | null {
	return value === undefined || value === null ? null : JSON.stringify(value);
}

/** 四期阶段7：会话累计 token 用量（GET /api/chat/sessions/:id 的加性顶层字段 usage） */
export interface SessionUsage {
	tokensIn: number;
	tokensOut: number;
	byModel: UsageSum['byModel'];
	usageComplete: boolean;
}

export class ChatRepo {
	/** 新建会话（RETURNING 自检：写后必须能读回） */
	async createSession(userId: string, title?: string): Promise<ChatSession> {
		const id = randomUUID();
		const rows = (await withRetry(
			(sql) => sql`
			INSERT INTO chat_sessions (id, user_id, title)
			VALUES (${id}, ${userId}, ${title ?? null})
			RETURNING id, title, summary, msg_count, last_active_at`,
		)) as Row[];
		if (rows.length === 0) throw new Error('chat: 写入后自检失败（RETURNING 为空）');
		return toSession(rows[0]);
	}

	/** 会话列表（按最近活跃倒序） */
	async listSessions(userId: string, limit = 20): Promise<ChatSession[]> {
		const rows = (await withRetry(
			(sql) => sql`
			SELECT id, title, summary, msg_count, last_active_at
			FROM chat_sessions WHERE user_id = ${userId}
			ORDER BY last_active_at DESC
			LIMIT ${limit}`,
		)) as Row[];
		return rows.map(toSession);
	}

	/** 读取单会话；归属校验在 SQL 层（他人/不存在返回 undefined，路由据此 404） */
	async getSession(userId: string, sessionId: string): Promise<ChatSession | undefined> {
		const rows = (await withRetry(
			(sql) => sql`
			SELECT id, title, summary, msg_count, last_active_at
			FROM chat_sessions WHERE id = ${sessionId} AND user_id = ${userId}`,
		)) as Row[];
		return rows.length > 0 ? toSession(rows[0]) : undefined;
	}

	/** 删除会话（级联删消息）；他人/不存在返回 false */
	async deleteSession(userId: string, sessionId: string): Promise<boolean> {
		const rows = (await withRetry(
			(sql) => sql`
			DELETE FROM chat_sessions WHERE id = ${sessionId} AND user_id = ${userId} RETURNING id`,
		)) as Row[];
		return rows.length > 0;
	}

	/**
	 * 写消息后触达（四期收尾修复轮 C3·增量式）：msg_count += delta、刷新最近活跃时间。
	 * delta 由调用方按本批真实落库行数传入（persistOutcome 传 inputs.length=N+1，含 tool 行），
	 * 修原恒 +1 只计 assistant 行、漏计 tool 行的 H3；读侧保持 O(1)，不引入派生 COUNT(*) 子查询（否决：listSessions 热路径 +20 次聚合）。
	 * 仅会话内部流程调用，会话归属已由上游校验。
	 */
	async touchSession(sessionId: string, delta = 1): Promise<boolean> {
		const rows = (await withRetry(
			(sql) => sql`
			UPDATE chat_sessions
			SET msg_count = msg_count + ${delta}, last_active_at = now()
			WHERE id = ${sessionId}
			RETURNING id`,
		)) as Row[];
		return rows.length > 0;
	}

	/** 写入/更新会话摘要（阶段 2 摘要管线用） */
	async setSummary(sessionId: string, summary: string): Promise<boolean> {
		const rows = (await withRetry(
			(sql) => sql`
			UPDATE chat_sessions SET summary = ${summary} WHERE id = ${sessionId} RETURNING id`,
		)) as Row[];
		return rows.length > 0;
	}

	/** 单条消息写入：RETURNING 自检（写后必须能读回） */
	async addMessage(sessionId: string, input: MessageInput): Promise<ChatMessage> {
		const id = randomUUID();
		const rows = (await withRetry(
			(sql) => sql`
			INSERT INTO chat_messages (id, session_id, role, content, tool_calls, tokens_in, tokens_out, usage_details)
			VALUES (
				${id}, ${sessionId}, ${input.role}, ${input.content},
				${jsonbParam(input.toolCalls)}::jsonb, ${input.tokensIn ?? null}, ${input.tokensOut ?? null}, ${jsonbParam(input.usageDetails)}::jsonb
			)
			RETURNING id, session_id, role, content, tool_calls, tokens_in, tokens_out, created_at`,
		)) as Row[];
		if (rows.length === 0) throw new Error('chat: 写入后自检失败（RETURNING 为空）');
		return toMessage(rows[0]);
	}

	/**
	 * 批量写入（单语句多值 INSERT 一次提交，复刻 KbRepo.createBatch 的原子模式）。
	 * 嵌套模板片段由驱动递归合并参数，无需字符串拼接；结果按 id 回映射保持输入原序。
	 */
	async addMessages(sessionId: string, inputs: MessageInput[]): Promise<ChatMessage[]> {
		if (inputs.length === 0) return [];
		const ids = inputs.map(() => randomUUID());
		const rows = (await withRetry((sql) => {
			const tuples = inputs.map(
				(input, i) =>
					sql`(${ids[i]}, ${sessionId}, ${input.role}, ${input.content}, ${jsonbParam(input.toolCalls)}::jsonb, ${input.tokensIn ?? null}, ${input.tokensOut ?? null}, ${jsonbParam(input.usageDetails)}::jsonb)`,
			);
			let values = tuples[0];
			for (let i = 1; i < tuples.length; i += 1) {
				values = sql`${values}, ${tuples[i]}`;
			}
			return sql`
				INSERT INTO chat_messages (id, session_id, role, content, tool_calls, tokens_in, tokens_out, usage_details)
				VALUES ${values}
				RETURNING id, session_id, role, content, tool_calls, tokens_in, tokens_out, created_at`;
		})) as Row[];
		if (rows.length !== inputs.length) {
			throw new Error(
				`chat: 批量写入自检失败（期望 ${inputs.length} 条，RETURNING ${rows.length} 条）`,
			);
		}
		const rowById = new Map(rows.map((r) => [r.id as string, r]));
		return ids.map((id) => toMessage(rowById.get(id)!));
	}

	/**
	 * 消息列表（游标分页）：ORDER BY created_at DESC, seq DESC 取再倒序返回（旧→新）。
	 * seq（C2 加的 identity 列）作同批 created_at 相同行的稳定次序键，消除随机序（H2）；复用现有 (session_id, created_at) 索引，不新建索引。
	 * before 传上一页最旧一条的 createdAt（ISO 串）；首页不传。
	 */
	async listMessages(
		sessionId: string,
		opts?: { limit?: number; before?: string },
	): Promise<ChatMessage[]> {
		const limit = opts?.limit ?? 40;
		const before = opts?.before ?? null;
		const rows = (await withRetry(
			(sql) => sql`
			SELECT id, session_id, role, content, tool_calls, tokens_in, tokens_out, created_at
			FROM chat_messages
			WHERE session_id = ${sessionId}
			AND (${before}::timestamptz IS NULL OR created_at < ${before}::timestamptz)
			ORDER BY created_at DESC, seq DESC
			LIMIT ${limit}`,
		)) as Row[];
		rows.reverse();
		return rows.map(toMessage);
	}

	/**
	 * 四期阶段7（加性）：会话累计 token 用量——单条 SQL SUM 聚合，NULL 记 0。
	 * tokens_in/out 由 persistOutcome 在每轮 assistant 消息上真实落库，此处只做读侧聚合，
	 * 不新建账本表、不写任何数据；会话归属已由上游 getSession(userId, id) 校验。
	 */
	async sumUsage(sessionId: string): Promise<SessionUsage> {
		const rows = (await withRetry(
			(sql) => sql`
			SELECT tokens_in, tokens_out, usage_details FROM chat_messages
			WHERE session_id = ${sessionId} AND role = 'assistant'`,
		)) as Row[];
		return aggregateUsage(rows);
	}
}

/** 历史记录缺少模型明细时保留 token 总数，同时明确标记不完整。 */
export function aggregateUsage(rows: Row[]): SessionUsage {
	const result: SessionUsage = {
		tokensIn: 0,
		tokensOut: 0,
		byModel: Object.create(null),
		usageComplete: true,
	};
	for (const row of rows) {
		result.tokensIn += Number(row.tokens_in ?? 0);
		result.tokensOut += Number(row.tokens_out ?? 0);
		const detail = row.usage_details as UsageSum | null;
		if (!detail?.usageComplete) result.usageComplete = false;
		for (const [model, usage] of Object.entries(detail?.byModel ?? {})) {
			if (!result.byModel[model])
				result.byModel[model] = { prompt_tokens: 0, completion_tokens: 0 };
			const part = result.byModel[model];
			part.prompt_tokens += usage.prompt_tokens;
			part.completion_tokens += usage.completion_tokens;
		}
	}
	return result;
}
