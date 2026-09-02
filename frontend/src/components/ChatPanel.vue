<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import { ApiError, isUnauthorizedError } from '@/api/client';
import { useChat } from '@/composables/useChat';
import { useProfile } from '@/composables/useProfile';
import { useVoiceInput } from '@/composables/useVoiceInput';
import { estimateCost, formatCny, formatTokens } from '@/utils/tokenBudget';

const emit = defineEmits<{
	close: [];
	/** 普通失败/成功提示：外层统一走 MemeToast */
	error: [message: string];
	/** 401 登录失效：外层回登录态 */
	unauthorized: [];
	/** 402 无钥匙：外层打开设置中心配钥匙 */
	'open-settings': [];
}>();

/* ---------------- 402/钥匙错误分流：逐字复刻 AiPanel fail() 语义 ---------------- */

const { profile, fetchProfile, markAiKeyMissing } = useProfile();

/** 引导卡可见性：档案就绪且未配置钥匙 */
const keyGuideVisible = computed(() => profile.value !== null && !profile.value.aiKey.configured);

function fail(err: unknown): void {
	if (isUnauthorizedError(err)) {
		emit('unauthorized');
		return;
	}
	if (err instanceof ApiError && err.code === 'AI_KEY_REQUIRED') {
		markAiKeyMissing();
		emit('error', err.message || '军师没钥匙，先配一把 🔑');
		emit('open-settings');
		return;
	}
	if (err instanceof ApiError && err.code === 'AI_KEY_INVALID') {
		emit('error', '密钥被上游拒了，已失效或欠费，请到设置中心重配 🔑');
		emit('open-settings');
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
	dismissCare,
} = useChat();

/* ---------------- 输入 ---------------- */

const MSG_MAX = 2000;
const inputText = ref('');
const inputRef = ref<HTMLTextAreaElement | null>(null);
const msgListRef = ref<HTMLElement | null>(null);

const canSend = computed(() => inputText.value.trim().length > 0 && !streaming.value);

async function handleSend(): Promise<void> {
	const msg = inputText.value.trim();
	if (!msg || streaming.value) return;
	inputText.value = '';
	try {
		await send(msg);
	} catch (err) {
		fail(err);
	}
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
	inputText.value = (inputText.value + text).slice(0, MSG_MAX);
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
	return estimateCost(s.tokensIn, s.tokensOut);
});

const costText = computed(() => (costInfo.value ? `本次对话约 ${formatCny(costInfo.value.cny)}` : ''));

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
	return `${c.model} 牌价：输入 ${c.tokensIn}/1000 × ¥${c.inputPerK} + 输出 ${c.tokensOut}/1000 × ¥${c.outputPerK} = ¥${c.cny}`;
});

/* ---------------- 工具轨迹折叠 ---------------- */

const showToolTrace = ref<Record<string, boolean>>({});

function toggleToolTrace(msgId: string): void {
	showToolTrace.value = { ...showToolTrace.value, [msgId]: !showToolTrace.value[msgId] };
}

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
});

/* ---------------- 卸载清理（四期阶段7） ---------------- */

onBeforeUnmount(() => {
	// 面板关闭时若还在录音：立刻释放麦克风（指示灯熄灭），不产生任何请求
	resetVoice();
});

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
							<span class="chat-session-meta">{{ s.msgCount }}条 · {{ formatTime(s.updatedAt) }}</span>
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
							<span class="chat-care-stat chat-care-stat--done">近7日 {{ care.stats.doneWeek }}</span>
						</div>
					</section>
					<p v-if="loadingMessages" class="chat-empty">军师翻记录中… 📜</p>
					<p v-else-if="messages.length === 0 && !streaming" class="chat-empty chat-empty--big">
						跟军师唠唠？它啥都能帮你整 💪
					</p>

					<!-- 消息气泡 -->
					<div
						v-for="msg in messages"
						:key="msg.id"
						class="chat-bubble"
						:class="`chat-bubble--${msg.role}`"
					>
						<!-- tool 消息：折叠展示 -->
						<template v-if="msg.role === 'tool'">
							<button
								class="chat-tool-toggle"
								type="button"
								@click="toggleToolTrace(msg.id)"
							>
								🔧 {{ msg.toolName || '工具' }}：{{ msg.content.slice(0, 40) }}
								<span class="chat-tool-arrow">{{ showToolTrace[msg.id] ? '▼' : '▶' }}</span>
							</button>
							<pre v-if="showToolTrace[msg.id]" class="chat-tool-detail">{{ msg.content }}</pre>
						</template>

						<!-- assistant 消息 -->
						<template v-else-if="msg.role === 'assistant'">
							<div class="chat-bubble-content">{{ msg.content }}</div>
							<!-- 工具轨迹折叠 -->
							<template v-if="msg.toolCalls && (msg.toolCalls as Array<{name:string}>).length">
								<button
									class="chat-tool-toggle"
									type="button"
									@click="toggleToolTrace(msg.id)"
								>
									🛠️ 军师干了啥（{{ (msg.toolCalls as Array<{name:string}>).length }}步）
									<span class="chat-tool-arrow">{{ showToolTrace[msg.id] ? '▼' : '▶' }}</span>
								</button>
								<ul v-if="showToolTrace[msg.id]" class="chat-trace-list">
									<li
										v-for="(tc, idx) in (msg.toolCalls as Array<{name:string;args?:unknown;ok:boolean;brief?:string}>)"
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
							<div class="chat-bubble-content">{{ msg.content }}</div>
						</template>
					</div>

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
							{{ streamContent }}<span class="chat-cursor">▌</span>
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
						<span class="chat-count" :class="{ over: inputText.length >= MSG_MAX }">
							{{ inputText.length }}/{{ MSG_MAX }}
						</span>
					</div>
				</footer>
			</div>
		</div>
	</aside>
</template>