<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import { ApiError, isUnauthorizedError, type ChatMessage, type ChatToolTrace } from '@/api/client';
import { useChat, ChatStreamError } from '@/composables/useChat';
import { useProfile } from '@/composables/useProfile';
import { useVoiceInput } from '@/composables/useVoiceInput';
import { estimateSessionCost, estimateAudioCost, formatCny, formatTokens } from '@/utils/tokenBudget';
import { safeSlice } from '@/utils/safeSlice';
import WeeklyPlanPanel from '@/components/WeeklyPlanPanel.vue';
import type { UserMemory } from '@/api/client';

const emit = defineEmits<{
	close: [];
	/** 普通失败/成功提示：外层统一走 MemeToast */
	error: [message: string];
	/** 401 登录失效：外层回登录态 */
	unauthorized: [];
	/** 402 无钥匙：外层打开设置中心配钥匙 */
	'open-settings': [];
	'tasks-changed': [];
}>();

/* ---------------- 402/钥匙错误分流：逐字复刻 AiPanel fail() 语义 ---------------- */

const { profile, fetchProfile, markAiKeyMissing } = useProfile();

/** 引导卡可见性：档案就绪且未配置钥匙 */
const keyGuideVisible = computed(() => profile.value !== null && !profile.value.aiKey.configured);

/**
 * 错误分流判定（修复轮 C9 / M5）：HTTP ApiError（流开启前）与 SSE error 帧的 ChatStreamError
 * 都携带 { status?, code? }，统一在这里判类——既有 fail() 与流中错误共用同一路由，
 * 杜绝"SSE 错误只显示文案、不弹钥匙引导"的第二套分流。
 */
function classifyAiError(err: { status?: number; code?: string }): 'unauthorized' | 'key-required' | 'key-invalid' | 'generic' {
	if (err.status === 401) return 'unauthorized';
	if (err.code === 'AI_KEY_REQUIRED') return 'key-required';
	if (err.code === 'AI_KEY_INVALID') return 'key-invalid';
	return 'generic';
}

function fail(err: unknown): void {
	// ChatStreamError 与 ApiError 同构携带 status/code：走同一套 classifyAiError 分流
	const carrier =
		err instanceof ApiError || err instanceof ChatStreamError
			? { status: err.status, code: err.code }
			: undefined;
	if (carrier) {
		switch (classifyAiError(carrier)) {
			case 'unauthorized':
				emit('unauthorized');
				return;
			case 'key-required':
				markAiKeyMissing();
				emit('error', (err as Error).message || '军师没钥匙，先配一把 🔑');
				emit('open-settings');
				return;
			case 'key-invalid':
				emit('error', '密钥被上游拒了，已失效或欠费，请到设置中心重配 🔑');
				emit('open-settings');
				return;
			case 'generic':
				break;
		}
	} else if (isUnauthorizedError(err)) {
		emit('unauthorized');
		return;
	}
	emit('error', err instanceof Error && err.message ? err.message : '军师陪聊翻车了 🫠');
}

/* ---------------- Chat 状态 ---------------- */

const {
	sessions,
	currentSessionId,
	messages,
	streaming,
	streamContent,
	toolEvents,
	usage,
	sessionUsage,
	loadingSessions,
	loadingMessages,
	error: chatError,
	fetchSessions,
	selectSession,
	removeSession,
	newSession,
	send,
	care,
	loadCare,
	dismissCare,
	memories,
	loadingMemories,
	fetchMemories,
	removeMemory,
} = useChat();

/* ---------------- 输入 ---------------- */

const MSG_MAX = 2000;
const inputText = ref('');
const inputRef = ref<HTMLTextAreaElement | null>(null);
const weeklyPlanRef = ref<InstanceType<typeof WeeklyPlanPanel> | null>(null);
const weeklyPlanEnabled = import.meta.env.VITE_GOAL_PLAN === 'on';
const goalTargetDate = ref('');
const msgListRef = ref<HTMLElement | null>(null);

const canSend = computed(() => inputText.value.trim().length > 0 && !streaming.value);

async function handleSend(): Promise<void> {
	const msg = inputText.value.trim();
	if (!msg || streaming.value) return;
	try {
		await send(msg);
		// 修复轮 C9（M4 输入保全）：只有发送成功才清空输入框；
		// 失败（无钥匙/断网/流中出错）时文字原样保留，用户改完可直接重发
		inputText.value = '';
		if (
			toolEvents.value.some((ev) =>
				['create_task', 'complete_task', 'update_task', 'propose_goal_plan', 'replan_goal_plan'].includes(ev.name),
			)
		) {
			emit('tasks-changed');
			void weeklyPlanRef.value?.refresh();
		}
	} catch (err) {
		fail(err);
	}
}

async function handleGeneratePlan(): Promise<void> {
	if (!inputText.value.trim() || streaming.value) return;
	await weeklyPlanRef.value?.start(inputText.value.trim(), goalTargetDate.value || undefined);
}

async function handlePlanSessionCreated(id: string): Promise<void> {
	try {
		await fetchSessions();
		await selectSession(id);
	} catch (error) { fail(error); }
}

function handleKeydown(e: KeyboardEvent): void {
	if (e.key === 'Enter' && !e.shiftKey) {
		e.preventDefault();
		void handleSend();
	}
}

/* ---------------- 四期阶段7：语音输入 ---------------- */

const {
	voiceSupported,
	voiceStatus,
	voiceErrorText,
	voiceSeconds,
	voiceTranscript,
	voiceLastError,
	startVoice,
	stopVoice,
	cancelVoice,
	consumeTranscript,
	consumeError,
	resetVoice,
} = useVoiceInput();

const voiceRecording = computed(() => voiceStatus.value === 'recording');
const voiceUploading = computed(() => voiceStatus.value === 'uploading');
/** 军师思考中/听写中不给点麦克风，避免两路上游打架 */
const micDisabled = computed(() => streaming.value || voiceUploading.value);

const micLabel = computed(() => {
	if (voiceUploading.value) return '军师听写中…';
	if (voiceRecording.value) return `正在录音 ${voiceSeconds.value}s，点一下收针`;
	return '语音输入（最长 60 秒，识别后可编辑再发送）';
});

/** C10-5：语音识别费用（录音状态旁提示）：后端实际模型 = qwen3-asr-flash，与前端默认值一致 */
const voiceCostText = computed(() => {
	if (voiceSeconds.value <= 0) return '';
	const { cny, estimated } = estimateAudioCost(voiceSeconds.value);
	if (cny <= 0) return '';
	return `识别约 ${formatCny(cny)}${estimated ? '（估）' : ''}`;
});

/** 麦克风主按钮：空闲 → 开始录音；录音中 → 收针送识别 */
function handleMic(): void {
	if (micDisabled.value) return;
	if (voiceRecording.value) {
		void stopVoice();
		return;
	}
	void startVoice();
}

/** 识别结果只填进输入框（绝不自动发送）：让用户改完再发，超长按 MSG_MAX 截断 */
watch(voiceTranscript, (text) => {
	if (text === null) return;
	inputText.value = safeSlice(inputText.value + text, MSG_MAX);
	consumeTranscript();
	void nextTick(() => inputRef.value?.focus());
});

/** 语音失败统一交给既有 fail() 分流：402 开设置中心配钥匙、其余 toast 提示改手输 */
watch(voiceLastError, (err) => {
	if (!err) return;
	consumeError();
	fail(err);
});

/* ---------------- 会话操作 ---------------- */

async function handleSelectSession(id: string): Promise<void> {
	try {
		await selectSession(id);
	} catch (err) {
		fail(err);
	}
}

async function handleDeleteSession(id: string): Promise<void> {
	if (!window.confirm('确定把这段对话送走？')) return;
	try {
		await removeSession(id);
		emit('error', '会话已清走 🧹');
	} catch (err) {
		fail(err);
	}
}

function handleNewSession(): void {
	newSession();
}

/* ---------------- Usage 展示 ---------------- */

const usageText = computed(() => {
	if (!usage.value) return '';
	const total = usage.value.prompt_tokens + usage.value.completion_tokens;
	return `约 ${total} tokens`;
});

/* ---------------- 四期阶段7：费用可视化 ---------------- */

/**
 * 本次对话（当前会话）累计花费。
 * 数据源 = useChat 的 sessionUsage（切会话吃后端 SQL SUM，本轮结束吃 SSE done 的 usage 增量）；
 * 单价 = 前端静态牌价表 utils/tokenBudget.ts（零依赖、不触网、无密钥、不建账本服务、不落新表）。
 * 服务端未回传模型 id，故按本项目默认档计价并把 estimated 置真，UI 明确标注「估算」。
 */
const costInfo = computed(() => {
	const s = sessionUsage.value;
	if (!s || (s.tokensIn <= 0 && s.tokensOut <= 0)) return null;
	return estimateSessionCost(s);
});

const costText = computed(() =>
	costInfo.value
		? `Agent 回复约 ${formatCny(costInfo.value.cny)}${costInfo.value.estimated ? '（估）' : ''}`
		: '',
);

/** 累计 token：↑输入 ↓输出（k/M 缩写，如 ↑1.2k ↓0.3k） */
const costTokensText = computed(() =>
	costInfo.value
		? `↑${formatTokens(costInfo.value.tokensIn)} ↓${formatTokens(costInfo.value.tokensOut)}`
		: '',
);

/** 悬浮显示完整算式，方便用户（和评审）复核金额怎么来的 */
const costTitle = computed(() => {
	const c = costInfo.value;
	if (!c) return '';
	return `${c.model}；按各模型静态单价估算，仅含 Agent 调用，不含摘要、检索向量、重排和语音费用。上游缺失的用量未计入。`;
});

/* ---------------- 工具轨迹折叠 ---------------- */

const showToolTrace = ref<Record<string, boolean>>({});

function toggleToolTrace(msgId: string): void {
	showToolTrace.value = { ...showToolTrace.value, [msgId]: !showToolTrace.value[msgId] };
}

/**
 * 工具轨迹单一来源渲染（修复轮 C9 / L4）。
 * 后端 persistOutcome 会把同一份 trace 双写：assistant.toolCalls（JSONB）+ 独立的 role:'tool' 行
 * （content = JSON.stringify({ name, args, ok, brief })，且从不返回 toolName 字段），
 * 旧模板两路都渲染导致"军师干了啥"出现两次。
 * 规则：assistant 带 toolCalls → 只认 toolCalls；紧随其后的 tool 行一律跳过；
 * 仅当 tool 行没有携带同批 toolCalls 的 assistant（历史数据/截断窗口）才独立渲染。
 */
interface ToolTraceRow {
	kind: 'trace';
	key: string;
	name: string;
	ok: boolean;
	brief?: string;
	/** 展开后显示的原始 JSON（tool 行原文；toolCalls 路径为序列化条目） */
	detail: string;
}

interface MessageRow {
	kind: 'message';
	key: string;
	msg: ChatMessage;
}

type ChatRow = MessageRow | ToolTraceRow;

/** 从 tool 行 content 的 JSON 解析真实工具名（解析失败回退"工具"，原文留给展开区） */
function parseToolRow(content: string): { name: string; ok: boolean; brief?: string } {
	try {
		const parsed = JSON.parse(content) as { name?: unknown; ok?: unknown; brief?: unknown };
		return {
			name: typeof parsed.name === 'string' && parsed.name !== '' ? parsed.name : '工具',
			ok: parsed.ok !== false,
			brief: typeof parsed.brief === 'string' ? parsed.brief : undefined,
		};
	} catch {
		return { name: '工具', ok: true };
	}
}

const chatRows = computed<ChatRow[]>(() => {
	const rows: ChatRow[] = [];
	let pendingTools: ChatMessage[] = [];
	const flushTools = (): void => {
		for (const t of pendingTools) {
			const info = parseToolRow(t.content);
			rows.push({
				kind: 'trace',
				key: t.id,
				name: info.name,
				ok: info.ok,
				brief: info.brief,
				detail: t.content,
			});
		}
		pendingTools = [];
	};
	for (const msg of messages.value) {
		if (msg.role === 'tool') {
			// 暂存：看下一条 assistant 是否已带同批 toolCalls
			pendingTools.push(msg);
			continue;
		}
		const calls = Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0 ? (msg.toolCalls as ChatToolTrace[]) : null;
		if (msg.role === 'assistant' && calls && pendingTools.length > 0) {
			// 双写去重：trace 已在 assistant.toolCalls 里，跳过冗余 tool 行
			pendingTools = [];
		} else {
			flushTools();
		}
		rows.push({ kind: 'message', key: msg.id, msg });
	}
	flushTools();
	return rows;
});

/* ---------------- 滚动到底部 ---------------- */

function scrollToBottom(): void {
	nextTick(() => {
		if (msgListRef.value) {
			msgListRef.value.scrollTop = msgListRef.value.scrollHeight;
		}
	});
}

watch([() => messages.value.length, streamContent], () => {
	scrollToBottom();
});

/* ---------------- 生命周期 ---------------- */

onMounted(async () => {
	if (!profile.value) {
		fetchProfile().catch(() => {});
	}
	try {
		await fetchSessions();
	} catch (err) {
		if (isUnauthorizedError(err)) emit('unauthorized');
	}
	// C10-2：面板打开时异步拉取记忆（不阻塞会话列表渲染）
	void fetchMemories();
	// M-5：关怀懒触发——面板首次挂载时才拉取（useChat 内 careFetched 防重复）
	void loadCare();
});

/* ---------------- 卸载清理（四期阶段7） ---------------- */

onBeforeUnmount(() => {
	// 面板关闭时若还在录音：立刻释放麦克风（指示灯熄灭），不产生任何请求
	resetVoice();
});

/* ---------------- C10-2：记忆展示辅助 ---------------- */

const KIND_LABELS: Record<UserMemory['kind'], string> = {
	fact: '事实',
	preference: '偏好',
	observation: '观察',
	recap: '回顾',
};

function kindLabel(kind: UserMemory['kind']): string {
	return KIND_LABELS[kind] ?? kind;
}

async function handleDeleteMemory(id: string): Promise<void> {
	try {
		await removeMemory(id);
		emit('error', '这条记忆已清除 🧹');
	} catch (err) {
		fail(err);
	}
}

/* ---------------- 时间格式化 ---------------- */

function formatTime(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return '';
	const p = (n: number): string => String(n).padStart(2, '0');
	return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
</script>

<template>
	<div class="chat-mask" aria-hidden="true" @click="emit('close')"></div>

	<aside class="chat-panel" aria-label="军师陪聊面板">
		<header class="chat-panel-head">
			<h2 class="chat-title">军师陪聊 💬</h2>
			<div class="chat-head-actions">
				<button class="btn btn--mini btn--green" type="button" @click="handleNewSession()">
					新对话 ✨
				</button>
				<button class="icon-btn chat-close" type="button" aria-label="关闭陪聊面板" @click="emit('close')">
					✕
				</button>
			</div>
		</header>

		<!-- 无钥匙引导 -->
		<section v-if="keyGuideVisible" class="chat-keyguide">
			<p class="chat-keyguide-text">🔑 军师要钥匙才能陪聊，去设置中心配一把吧</p>
			<button class="btn btn--mini btn--yellow" type="button" @click="emit('open-settings')">
				去配钥匙 ⚙️
			</button>
		</section>

		<div class="chat-layout">
			<!-- 会话侧列 -->
			<nav class="chat-sidebar" aria-label="会话列表">
				<p v-if="loadingSessions" class="chat-empty">加载中… 🏃</p>
				<p v-else-if="sessions.length === 0" class="chat-empty">
					还没聊过天，来一句？🎤
				</p>
				<ul v-else class="chat-session-list">
					<li
						v-for="s in sessions"
						:key="s.id"
						class="chat-session-item"
						:class="{ active: s.id === currentSessionId }"
					>
						<button
							class="chat-session-btn"
							type="button"
							:disabled="streaming"
							@click="handleSelectSession(s.id)"
						>
							<span class="chat-session-title">{{ s.title || '新对话' }}</span>
							<span class="chat-session-meta">{{ s.msgCount }}条 · {{ formatTime(s.lastActiveAt) }}</span>
						</button>
						<button
							class="icon-btn chat-session-del"
							type="button"
							aria-label="删除会话"
							:disabled="streaming"
							@click.stop="handleDeleteSession(s.id)"
						>
							🗑
						</button>
					</li>
				</ul>
			</nav>

			<!-- 消息区 -->
			<div class="chat-main">
				<div ref="msgListRef" class="chat-messages">
					<!-- 四期阶段6：主动关怀置顶卡（懒触发，命中才渲染；sticky 悬于消息流顶部，可收起） -->
					<section v-if="care" class="chat-care" aria-label="军师主动留言">
						<div class="chat-care-head">
							<span class="chat-care-badge">🎖️ 军师主动留言</span>
							<button
								class="icon-btn chat-care-close"
								type="button"
								aria-label="收起关怀留言"
								@click="dismissCare()"
							>
								✕
							</button>
						</div>
						<p class="chat-care-text">{{ care.message }}</p>
						<div class="chat-care-stats">
							<span class="chat-care-stat chat-care-stat--over">逾期 {{ care.stats.overdue }}</span>
							<span class="chat-care-stat chat-care-stat--today">今日 {{ care.stats.today }}</span>
							<span class="chat-care-stat chat-care-stat--done">近7日有动静 {{ care.stats.doneWeek }}</span>
						</div>
					</section>
					<p v-if="loadingMessages" class="chat-empty">军师翻记录中… 📜</p>
					<p v-else-if="messages.length === 0 && !streaming" class="chat-empty chat-empty--big">
						跟军师唠唠？它啥都能帮你整 💪
					</p>

						<!-- 消息气泡（修复轮 C9：chatRows 单一来源渲染——tool 行与 assistant.toolCalls 双写去重） -->
						<WeeklyPlanPanel
							v-if="weeklyPlanEnabled"
							ref="weeklyPlanRef"
							:session-id="currentSessionId"
							@session-created="handlePlanSessionCreated"
							@tasks-changed="emit('tasks-changed')"
							@error="fail"
						/>
						<template v-for="row in chatRows" :key="row.key">
					<!-- 独立 tool 轨迹行：仅当该消息没有同批 toolCalls 时才会出现在这里，工具名从 content JSON 解析 -->
					<div v-if="row.kind === 'trace'" class="chat-bubble chat-bubble--tool">
						<button
							class="chat-tool-toggle"
							type="button"
							@click="toggleToolTrace(row.key)"
						>
							🔧 {{ row.name }}{{ row.ok ? '' : '（没办成）' }}
							<span v-if="row.brief" class="chat-trace-brief">— {{ row.brief }}</span>
							<span class="chat-tool-arrow">{{ showToolTrace[row.key] ? '▼' : '▶' }}</span>
						</button>
						<pre v-if="showToolTrace[row.key]" class="chat-tool-detail">{{ row.detail }}</pre>
					</div>

					<div
						v-else
						class="chat-bubble"
						:class="`chat-bubble--${row.msg.role}`"
					>
						<!-- assistant 消息 -->
						<template v-if="row.msg.role === 'assistant'"><div class="chat-ai-label">🏷️ AI 生成内容 · 请核实后使用</div>
							<div class="chat-bubble-content">{{ row.msg.content }}</div>
							<!-- 工具轨迹折叠（单一来源：assistant.toolCalls 优先） -->
							<template v-if="row.msg.toolCalls && (row.msg.toolCalls as ChatToolTrace[]).length">
								<button
									class="chat-tool-toggle"
									type="button"
									@click="toggleToolTrace(row.msg.id)"
								>
									🛠️ 军师干了啥（{{ (row.msg.toolCalls as ChatToolTrace[]).length }}步）
									<span class="chat-tool-arrow">{{ showToolTrace[row.msg.id] ? '▼' : '▶' }}</span>
								</button>
								<ul v-if="showToolTrace[row.msg.id]" class="chat-trace-list">
									<li
										v-for="(tc, idx) in (row.msg.toolCalls as ChatToolTrace[])"
										:key="idx"
										class="chat-trace-item"
										:class="{ ok: tc.ok, fail: !tc.ok }"
									>
										<span class="chat-trace-name">{{ tc.name }}</span>
										<span class="chat-trace-status">{{ tc.ok ? '✓' : '✗' }}</span>
										<span v-if="tc.brief" class="chat-trace-brief">{{ tc.brief }}</span>
									</li>
								</ul>
							</template>
						</template>

						<!-- user 消息 -->
						<template v-else>
							<div class="chat-bubble-content">{{ row.msg.content }}</div>
						</template>
					</div>
					</template>

					<!-- 流式渲染中 -->
					<div v-if="streaming" class="chat-bubble chat-bubble--assistant chat-bubble--streaming">
						<!-- 工具进度条 -->
						<div v-if="toolEvents.length" class="chat-tool-progress">
							<p v-for="(te, idx) in toolEvents" :key="idx" class="chat-tool-progress-item">
								<span class="chat-tool-spinner">⚙️</span>
								军师正在{{ te.type === 'tool_start' ? '翻你的待办' : '处理完毕' }}：{{ te.name }}
								<span v-if="te.brief" class="chat-tool-brief">— {{ te.brief }}</span>
							</p>
						</div>
						<!-- 逐字渲染 -->
						<div class="chat-bubble-content">
							{{ streamContent }}<span class="chat-cursor">▌</span><div class="chat-ai-label">🏷️ AI 生成中 · 请核实后使用</div>
						</div>
					</div>

					<!-- 错误提示 -->
					<div v-if="chatError" class="chat-error">💥 {{ chatError }}</div>
				</div>

				<!-- 底部输入区 -->
				<footer class="chat-input-area">
					<!-- 四期阶段7：语音状态条（录音可视化 + 取消 + 失败提示） -->
					<div
						v-if="voiceStatus !== 'idle' || voiceErrorText"
						class="chat-voice"
						:class="`chat-voice--${voiceStatus}`"
						role="status"
					>
						<template v-if="voiceRecording">
							<span class="chat-voice-dot" aria-hidden="true"></span>
							<span class="chat-voice-text">
								正在录音 {{ voiceSeconds }}/60 秒，说完点麦克风收针
								<span v-if="voiceCostText" class="chat-voice-cost">{{ voiceCostText }}</span>
							</span>
							<button class="btn btn--mini btn--danger" type="button" @click="cancelVoice()">
								取消 ✕
							</button>
						</template>
						<template v-else-if="voiceUploading">
							<span class="chat-voice-spinner" aria-hidden="true">⚙️</span>
							<span class="chat-voice-text">军师听写中…（{{ voiceSeconds }} 秒录音）</span>
						</template>
						<template v-else-if="voiceErrorText">
							<span class="chat-voice-text">🎙️ {{ voiceErrorText }}</span>
							<button class="btn btn--mini" type="button" @click="cancelVoice()">知道了</button>
						</template>
					</div>
					<!-- 四期阶段7：费用可视化（本次对话累计花费 + ↑↓累计 token），纯前端牌价换算 -->
					<div v-if="costText" class="chat-cost" :title="costTitle">
						<span class="chat-cost-money">💸 {{ costText }}</span>
						<span v-if="costTokensText" class="chat-cost-tokens">{{ costTokensText }}</span>
						<span v-if="costInfo?.estimated" class="chat-cost-est">估算</span>
					</div>
					<div v-if="usageText" class="chat-usage">{{ usageText }}</div>
					<div class="chat-input-row">
						<textarea
							ref="inputRef"
							v-model="inputText"
							class="input chat-input"
							rows="2"
							:maxlength="MSG_MAX"
							placeholder="跟军师说点什么… (Enter 发送, Shift+Enter 换行)"
							:disabled="streaming"
							@keydown="handleKeydown"
						></textarea>
						<button
							v-if="voiceSupported"
							class="btn btn--pink chat-mic"
							:class="{ recording: voiceRecording, uploading: voiceUploading }"
							type="button"
							:disabled="micDisabled"
							:aria-label="micLabel"
							:title="micLabel"
							@click="handleMic()"
						>
							{{ voiceUploading ? '⏳' : voiceRecording ? '⏹' : '🎤' }}
						</button>
						<button
							class="btn btn--yellow chat-send"
							type="button"
							:disabled="!canSend"
							@click="handleSend()"
						>
							{{ streaming ? '军师思考中…' : '发送 🚀' }}
						</button>
					</div>
					<div class="chat-input-foot">
						<label v-if="weeklyPlanEnabled" class="chat-plan-deadline">可选截止日期
							<input v-model="goalTargetDate" type="date" aria-label="目标截止日期" />
						</label>
						<button
							v-if="weeklyPlanEnabled"
							class="btn btn--mini btn--pink chat-plan-button"
							type="button"
							:disabled="!canSend"
							@click="handleGeneratePlan()"
						>规划目标</button>
						<span class="chat-count" :class="{ over: inputText.length >= MSG_MAX }">
							{{ inputText.length }}/{{ MSG_MAX }}
						</span>
					</div>
				</footer>
			</div>
		</div>

		<!-- C10-2：军师记住了啥（用户画像记忆管理） -->
		<section class="chat-memories" aria-label="军师记住了啥">
			<h3 class="chat-memories-title">🧠 军师记住了啥</h3>
			<p v-if="loadingMemories" class="chat-memories-empty">翻记忆中… 🏃</p>
			<p v-else-if="memories.length === 0" class="chat-memories-empty">
				还没记住什么，多聊聊就有了 💬
			</p>
			<ul v-else class="chat-memories-list">
				<li v-for="m in memories" :key="m.id" class="chat-memory-item">
					<span class="chat-memory-kind" :class="'chat-memory-kind--' + m.kind">
						{{ kindLabel(m.kind) }}
					</span>
					<span class="chat-memory-content">{{ m.content }}</span>
					<span v-if="m.confidence !== null" class="chat-memory-conf">
						{{ Math.round(m.confidence * 100) }}%
					</span>
					<span class="chat-memory-time">{{ formatTime(m.createdAt) }}</span>
					<button
						class="icon-btn chat-memory-del"
						type="button"
						aria-label="删除这条记忆"
						@click="handleDeleteMemory(m.id)"
					>
						🗑
					</button>
				</li>
			</ul>
		</section>
	</aside>
</template>
