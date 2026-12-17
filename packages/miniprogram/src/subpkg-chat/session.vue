<script setup lang="ts">
import { accumulateUsage, newClientTurnId } from '@todo/api-core';

import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { onLoad, onShow } from '@dcloudio/uni-app';
import { aiApi, ApiError, chatApi, ChatStreamError, EMPTY_REPLY_FALLBACK, isUnauthorizedError } from '@todo/api-core';
import type { ChatMessage, ChatToolTrace, UserMemory } from '@todo/api-core';

import MemeToast from '@/components/MemeToast.vue';
import PrivacyDialog from '@/components/PrivacyDialog.vue';
import GoalPlans from '@/components/GoalPlans.vue';
import { useAuth } from '@/composables/useAuth';
import { useChat } from '@/composables/useChat';
import { useVoiceInput } from '@/composables/useVoiceInput';
import { markSessionRead } from '@/utils/chatRead';
import { safeSlice } from '@/utils/safeSlice';
import { estimateSessionCost, formatCny, formatTokens } from '@/utils/tokenBudget';

/* ---------------- 契约 ---------------- */

const MSG_MAX = 2000;
const BRIEF_MAX = 60;
/** JSON 回退模式的本地开关（线上排查用） */
const JSON_MODE_KEY = 'niuma-chat-json-mode';

const KIND_LABELS: Record<UserMemory['kind'], string> = {
  fact: '事实',
  preference: '偏好',
  observation: '观察',
  recap: '小结',
};

/* ---------------- 全局态 ---------------- */

const { user, checkSession, markLoggedOut } = useAuth();
const {
  sessions,
  currentSessionId,
  messages,
  streaming,
  streamContent,
  toolEvents,
  usage,
  sessionUsage,
  loadingMessages,
  error,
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
  stamp,
  isCurrent,
} = useChat();

const toastMessage = ref('');
const toastKey = ref(0);
const goalPlanEnabled = import.meta.env.VITE_GOAL_PLAN === 'on';
const goalPlansRef = ref<InstanceType<typeof GoalPlans> | null>(null);

async function handleGoalPlan(): Promise<void> {
  const goal = input.value.trim();
  if (!goal) { say('先在输入框写下想实现的目标'); return; }
  await goalPlansRef.value?.start(goal);
}

function say(message: string): void {
  toastMessage.value = message;
  toastKey.value += 1;
}

function goLogin(): void {
  uni.switchTab({ url: '/pages/mine/index' });
}

function sessionExpired(): void {
  markLoggedOut();
  say('登录已失效，先回「我的」重新打卡 🕐');
  goLogin();
}

/** 402 没钥匙 / 钥匙失效：弹窗引到分包设置页，杜绝静默失败 */
function offerKeySetup(): void {
  uni.showModal({
    title: '军师要钥匙 🔑',
    content: '对话要你自己的百炼密钥，现在去配一把？',
    confirmText: '去配钥匙',
    cancelText: '先不',
    success: (res) => {
      if (res.confirm) uni.navigateTo({ url: '/subpkg-settings/apikey' });
    },
  });
}

function fail(err: unknown): void {
  if (isUnauthorizedError(err)) {
    sessionExpired();
    return;
  }
  const code = (err as { code?: string })?.code;
  if (code === 'AI_KEY_REQUIRED' || code === 'AI_KEY_INVALID') {
    say(code === 'AI_KEY_REQUIRED' ? '军师没钥匙，先配一把 🔑' : '密钥被上游拒了，重配一把 🔑');
    offerKeySetup();
    return;
  }
  say(err instanceof Error && err.message ? err.message : '军师没接上话，稍后再试 🫠');
}

/* ---------------- 路由入参 ---------------- */

let routeSessionId = '';

onLoad((options) => {
  const raw = (options as { id?: string } | undefined)?.id;
  routeSessionId = raw ? decodeURIComponent(raw) : '';
});

/* ---------------- 消息行（单一渲染来源） ---------------- */

interface ToolRow {
  kind: 'tool';
  key: string;
  name: string;
  ok: boolean;
  brief: string;
}
interface MsgRow {
  kind: 'msg';
  key: string;
  msg: ChatMessage;
  traces: ChatToolTrace[];
}
type Row = ToolRow | MsgRow;

/** assistant.toolCalls 可能为 null / 任意 JSONB，逐条收敛成 ChatToolTrace */
function normalizeTraces(raw: unknown[] | null | undefined): ChatToolTrace[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatToolTrace[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const trace = item as Partial<ChatToolTrace>;
    if (typeof trace.name !== 'string' || trace.name === '') continue;
    out.push({
      name: trace.name,
      ok: trace.ok !== false,
      brief: typeof trace.brief === 'string' ? trace.brief : '',
    });
  }
  return out;
}

/** role === 'tool' 的历史行：content 是 JSON 串，解不出来就按纯文本兜底 */
function parseToolRow(msg: ChatMessage): ToolRow | null {
  const raw = (msg.content ?? '').trim();
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as Partial<ChatToolTrace>;
    if (obj && typeof obj.name === 'string' && obj.name !== '') {
      return {
        kind: 'tool',
        key: msg.id,
        name: obj.name,
        ok: obj.ok !== false,
        brief: typeof obj.brief === 'string' ? obj.brief : '',
      };
    }
  } catch {
    // 不是 JSON，走下面的纯文本兜底
  }
  return { kind: 'tool', key: msg.id, name: '工具', ok: true, brief: safeSlice(raw, BRIEF_MAX) };
}

/**
 * 后端会把工具轨迹双写：既落一条 role='tool' 的消息，又把它塞进随后 assistant 的 toolCalls。
 * 渲染时以 assistant.toolCalls 为准，丢弃紧邻的冗余 tool 行，避免同一件事显示两遍。
 */
const historyRows = computed<Row[]>(() => {
  const rows: Row[] = [];
  let pending: ToolRow[] = [];
  const flush = (): void => {
    if (pending.length > 0) {
      rows.push(...pending);
      pending = [];
    }
  };
  for (const msg of messages.value) {
    if (msg.role === 'tool') {
      const parsed = parseToolRow(msg);
      if (parsed) pending.push(parsed);
      continue;
    }
    if (msg.role === 'assistant') {
      const traces = normalizeTraces(msg.toolCalls);
      if (traces.length > 0) pending = [];
      flush();
      rows.push({ kind: 'msg', key: msg.id, msg, traces });
      continue;
    }
    flush();
    rows.push({ kind: 'msg', key: msg.id, msg, traces: [] });
  }
  flush();
  return rows;
});

/** 流式中的临时气泡：内容边收边长，收尾后由 done 帧换成真消息 */
const liveRow = computed<MsgRow | null>(() => {
  if (!streaming.value) return null;
  const live: ChatMessage = {
    id: 'live-stream',
    role: 'assistant',
    content: streamContent.value,
    createdAt: new Date().toISOString(),
  };
  return { kind: 'msg', key: 'live-stream', msg: live, traces: [] };
});

const rows = computed<Row[]>(() => {
  const live = liveRow.value;
  return live ? [...historyRows.value, live] : historyRows.value;
});

const hasRows = computed(() => rows.value.length > 0);

/* ---------------- 自动滚底 ---------------- */

/** scrollIntoView 替代：scroll-view 只认 id，且同值不重复触发，故先清空再回填 */
const scrollAnchor = ref('');

async function scrollToBottom(): Promise<void> {
  scrollAnchor.value = '';
  await nextTick();
  const count = rows.value.length;
  scrollAnchor.value = count > 0 ? `row-${count - 1}` : '';
}

watch([() => rows.value.length, streamContent], () => {
  void scrollToBottom();
});

/* ---------------- 工具轨迹折叠 ---------------- */

const openTraces = ref<Record<string, boolean>>({});

function toggleTrace(key: string): void {
  openTraces.value = { ...openTraces.value, [key]: !openTraces.value[key] };
}

function traceText(trace: ChatToolTrace): string {
  const brief = (trace.brief ?? '').trim();
  return brief || (trace.ok ? '执行完成' : '执行失败');
}

/* ---------------- 发送（流式 + JSON 回退） ---------------- */

const input = ref('');
const sending = ref(false);

const canSend = computed(() => input.value.trim() !== '' && !streaming.value && !sending.value);

function onInput(e: any): void {
  input.value = safeSlice(String(e.detail.value ?? ''), MSG_MAX);
}

/**
 * 回退方案：微信小程序的 enableChunked 在部分基础库 / 企业代理下不稳
 * （onChunkReceived 不触发或分片被截断）。真出问题时后端把 AGENT_STREAM=off
 * 切到 JSON 模式，前端走 chatApi.send() 一次性取全量回复；
 * 本地 storage 置 '1' 可强制 JSON 模式，便于线上比对排查。
 */
const jsonMode = ref(false);

function readJsonMode(): boolean {
  try {
    return uni.getStorageSync(JSON_MODE_KEY) === '1';
  } catch {
    return false;
  }
}

async function sendJson(text: string, clientTurnId: string, appendUser = true, sessionId = currentSessionId.value, selectedModel = modelParam()): Promise<void> {
  const gen = stamp();
  const userMsg: ChatMessage = {
    id: `local-user-${Date.now()}`,
    role: 'user',
    content: text,
    createdAt: new Date().toISOString(),
  };
  if (appendUser) messages.value = [...messages.value, userMsg];
  streaming.value = true;
  try {
    const reply = await chatApi.send({
      sessionId: sessionId ?? undefined,
      message: text,
      model: selectedModel,
	  clientTurnId,
    });
    if (!isCurrent(gen)) return;
    currentSessionId.value = reply.sessionId;
    const assistantMsg: ChatMessage = {
      id: `local-${Date.now()}`,
      role: 'assistant',
      content: reply.reply?.trim() ? reply.reply : EMPTY_REPLY_FALLBACK,
      toolCalls: reply.toolTrace?.length ? reply.toolTrace : undefined,
      tokensIn: reply.usage?.prompt_tokens ?? null,
      tokensOut: reply.usage?.completion_tokens ?? null,
      createdAt: new Date().toISOString(),
    };
    messages.value = [...messages.value, assistantMsg];
    if (reply.usage) {
      usage.value = reply.usage;
      sessionUsage.value = accumulateUsage(sessionUsage.value, reply.usage);
    }
    await fetchSessions().catch(() => {});
  } finally {
    if (isCurrent(gen)) streaming.value = false;
  }
}

let activeClientTurnId = '';
let pendingClientTurn: { id: string; text: string; sessionId: string | null; model?: string } | null = null;
async function dispatch(text: string): Promise<void> {
  const sessionIdAtSubmit = currentSessionId.value;
  const selectedModel = modelParam();
  const clientTurnId = pendingClientTurn?.text === text && pendingClientTurn.sessionId === sessionIdAtSubmit && pendingClientTurn.model === selectedModel
    ? pendingClientTurn.id : newClientTurnId();
  pendingClientTurn = { id: clientTurnId, text, sessionId: sessionIdAtSubmit, model: selectedModel };
  activeClientTurnId = clientTurnId;
  if (jsonMode.value) {
    await sendJson(text, clientTurnId, true, sessionIdAtSubmit, selectedModel);
    pendingClientTurn = null;
    return;
  }
  try {
    await send(text, selectedModel, clientTurnId);
    pendingClientTurn = null;
  } catch (err) {
    let lookupError: unknown;
    const turn = await chatApi.getTurn(clientTurnId).catch((error) => { lookupError = error; return null; });
    if (turn?.status === 'completed' && turn.result) {
      await selectSession(turn.result.sessionId);
      pendingClientTurn = null;
      return;
    }
    if (turn?.status === 'running' || turn?.status === 'outcome_unknown') {
      say(turn.status === 'running' ? '这轮仍在处理，请稍后刷新会话' : '回合结果无法核实，请先核对任务和记忆');
      return;
    }
    // Only a confirmed 404 means the first submission was never claimed.
    if ((err instanceof ChatStreamError || err instanceof ApiError) && (lookupError as { status?: number } | undefined)?.status === 404) {
      jsonMode.value = true;
      say('流式通道不稳，已切 JSON 模式重发 🪫');
      await sendJson(text, clientTurnId, false, sessionIdAtSubmit, selectedModel);
      pendingClientTurn = null;
      return;
    }
    if (turn?.status === 'failed') pendingClientTurn = null;
    throw err;
  }
}

async function handleSend(): Promise<void> {
  const text = input.value.trim();
  if (!text || streaming.value || sending.value) return;
  sending.value = true;
  try {
    await dispatch(text);
    // 只有真发出去才清空，失败时留着原文方便重试
    input.value = '';
    markRead();
    void goalPlansRef.value?.refresh();
    await scrollToBottom();
  } catch (err) {
    fail(err);
  } finally {
    sending.value = false;
  }
}

/**
 * 「停」的诚实语义：useChat 没有对外暴露 abort，小程序端 enableChunked 的连接也无法从页面层掐断，
 * 所以这里只做两件事——解锁输入框、丢掉已收到的半截流。
 * 后端那一轮仍会跑完并落库，重新进入会话能看到完整回复。
 */
async function handleStop(): Promise<void> {
  if (!streaming.value) return;
  streaming.value = false;
  streamContent.value = '';
  toolEvents.value = [];
  say('半截回复已丢掉，输入解锁；这一轮后端仍会跑完并落库 ✋');
  if (activeClientTurnId) {
    const turn = await chatApi.getTurn(activeClientTurnId).catch(() => null);
    if (turn?.status === 'completed' && turn.result) await selectSession(turn.result.sessionId).catch(() => {});
    else if (turn?.status === 'outcome_unknown') say('回合结果无法核实，请先核对任务和记忆');
  }
}

/* ---------------- 模型选择 ---------------- */

const modelOptions = ref<string[]>([]);
const model = ref('');

const modelRange = computed(() => ['跟随默认档', ...modelOptions.value]);
const modelIndex = computed(() => {
  const i = modelOptions.value.indexOf(model.value);
  return i >= 0 ? i + 1 : 0;
});
const modelLabel = computed(() => modelRange.value[modelIndex.value] ?? '跟随默认档');

function modelParam(): string | undefined {
  return model.value || undefined;
}

function onModelChange(e: any): void {
  const idx = Number(e.detail.value);
  model.value = idx > 0 ? (modelOptions.value[idx - 1] ?? '') : '';
}

async function loadModels(): Promise<void> {
  try {
    const catalog = await aiApi.models();
    modelOptions.value = catalog.text.options;
  } catch {
    // 模型清单拉不到不阻断对话：不传 model，走后端默认档
  }
}

/* ---------------- 语音输入 ---------------- */

const {
  voiceStatus,
  voiceSeconds,
  voiceTranscript,
  voiceLastError,
  startVoice,
  stopVoice,
  cancelVoice,
  consumeTranscript,
  consumeError,
  resetVoice,
  MAX_RECORD_SECONDS,
} = useVoiceInput();

const voiceRecording = computed(() => voiceStatus.value === 'recording');
const voiceUploading = computed(() => voiceStatus.value === 'uploading');
const voicePercent = computed(() => Math.min(100, Math.round((voiceSeconds.value / MAX_RECORD_SECONDS) * 100)));

function handleMic(): void {
  if (voiceUploading.value || streaming.value) return;
  if (voiceRecording.value) {
    void stopVoice();
    return;
  }
  void startVoice();
}

/** 转写只填进输入框，绝不自动发送 */
watch(voiceTranscript, (text) => {
  if (text === null) return;
  input.value = safeSlice(input.value + text, MSG_MAX);
  consumeTranscript();
  say('听写完毕，改两笔再发 ✍️');
});

watch(voiceLastError, (err) => {
  if (!err) return;
  consumeError();
  fail(err);
});

/* ---------------- 费用 ---------------- */

const costText = computed(() => {
  const u = usage.value;
  if (!u) return '';
  const est = estimateSessionCost({ ...u, tokensIn: u.prompt_tokens, tokensOut: u.completion_tokens });
  const modelName = est.model ? ` · ${est.model}` : '';
  return `本轮 ${formatTokens(est.tokensIn)} 入 / ${formatTokens(est.tokensOut)} 出 ≈ ${formatCny(est.cny)}${
    est.estimated ? '（估）' : ''
  }${modelName}`;
});

const sessionCostText = computed(() => {
  const s = sessionUsage.value;
  if (!s || (s.tokensIn <= 0 && s.tokensOut <= 0)) return '';
  const est = estimateSessionCost(s);
  return `Agent 累计 ${formatTokens(s.tokensIn + s.tokensOut)} token ≈ ${formatCny(est.cny)}（估算；不含摘要、检索和语音；${est.model}）`;
});

/* ---------------- 关怀 / 记忆 ---------------- */

async function loadCareOnce(): Promise<void> {
  try {
    await loadCare();
  } catch {
    // getCare 内部已把异常吞成 null
  }
}

const showMemories = ref(false);

function toggleMemories(): void {
  showMemories.value = !showMemories.value;
  if (showMemories.value) void fetchMemories();
}

function kindLabel(kind: UserMemory['kind']): string {
  return KIND_LABELS[kind] ?? '记忆';
}

function handleDeleteMemory(memory: UserMemory): void {
  uni.showModal({
    title: '忘掉这条？',
    content: `军师会立刻忘记「${safeSlice(memory.content, 30)}」，以后不再引用。`,
    confirmText: '忘掉',
    cancelText: '留着',
    success: (res) => {
      if (res.confirm) void runDeleteMemory(memory.id);
    },
  });
}

async function runDeleteMemory(id: string): Promise<void> {
  try {
    await removeMemory(id);
    uni.vibrateShort({ type: 'light', fail: () => {} });
    say('这条记忆已抹掉 🧹');
  } catch (err) {
    fail(err);
  }
}

/* ---------------- 会话管理 ---------------- */

const sessionTitle = computed(() => {
  const id = currentSessionId.value;
  if (!id) return '新会话';
  const found = sessions.value.find((s) => s.id === id);
  return found?.title?.trim() || found?.summary?.trim() || '对话中';
});

function markRead(): void {
  const id = currentSessionId.value;
  if (!id) return;
  const found = sessions.value.find((s) => s.id === id);
  markSessionRead(id, found?.lastActiveAt ?? new Date().toISOString());
}

function handleDeleteSession(): void {
  const id = currentSessionId.value;
  if (!id) {
    say('新会话还没落库，没什么可删的 🤷');
    return;
  }
  uni.showModal({
    title: '撕掉这本？',
    content: '本会话所有消息会一起删掉，云端不留底。',
    confirmText: '撕掉',
    cancelText: '留着',
    success: (res) => {
      if (res.confirm) void runDeleteSession(id);
    },
  });
}

async function runDeleteSession(id: string): Promise<void> {
  try {
    await removeSession(id);
    uni.vibrateShort({ type: 'light', fail: () => {} });
    say('会话已删除 🗑️');
    uni.navigateBack({ fail: () => {} });
  } catch (err) {
    fail(err);
  }
}

function handleNew(): void {
  newSession();
  input.value = '';
  say('开了新会话，从头聊 📄');
}

function goBack(): void {
  uni.navigateBack({
    fail: () => {
      uni.redirectTo({ url: '/subpkg-chat/index' });
    },
  });
}

/* ---------------- 时间 ---------------- */

function formatTime(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/* ---------------- 生命周期 ---------------- */

async function bootstrap(): Promise<void> {
  if (!user.value) await checkSession();
  if (!user.value) return;
  await loadModels();
  if (routeSessionId && routeSessionId !== currentSessionId.value) {
    try {
      await selectSession(routeSessionId);
    } catch (err) {
      fail(err);
      return;
    }
  }
  if (sessions.value.length === 0) await fetchSessions().catch(() => {});
  void loadCareOnce();
  markRead();
  await scrollToBottom();
}

onShow(() => {
  void bootstrap();
  void goalPlansRef.value?.refresh();
});

onBeforeUnmount(() => {
  resetVoice();
});
</script>

<template>
  <view class="chat">
    <MemeToast v-if="toastKey > 0" :key="toastKey" :message="toastMessage" @close="toastKey = 0" />
    <!-- Spec 5.2：录音（scope.record）是隐私接口，没授权微信会直接卡住 -->
    <PrivacyDialog scene="AI 助手对话" />

    <!-- 未登录闸门 -->
    <view v-if="!user" class="gate-wrap">
      <view class="card gate">
        <text class="section-title">先登录再找军师 🔒</text>
        <text class="gate-text">对话记录跟着账号走。</text>
        <view class="btn btn--yellow gate-btn" @tap="goLogin">
          <text>去登录</text>
        </view>
      </view>
    </view>

    <template v-else>
      <!-- 顶栏 -->
      <view class="topbar">
        <view class="icon-btn" @tap="goBack">
          <text>‹</text>
        </view>
        <view class="topbar-title">
          <text class="topbar-name">{{ sessionTitle }}</text>
          <text class="topbar-sub">{{ jsonMode ? 'JSON 回退模式' : '流式模式' }} · {{ rows.length }} 行</text>
        </view>
        <picker :range="modelRange" :value="modelIndex" @change="onModelChange">
          <view class="chip topbar-model">
            <text>{{ modelLabel }}</text>
          </view>
        </picker>
        <view class="icon-btn" @tap="handleNew">
          <text>＋</text>
        </view>
        <view class="icon-btn icon-btn--danger" @tap="handleDeleteSession">
          <text>🗑</text>
        </view>
      </view>

      <!-- 关怀卡 -->
      <view v-if="care" class="care">
        <view class="care-head">
          <text class="care-title">军师碎碎念</text>
          <view class="care-close" @tap="dismissCare">
            <text class="care-close-text">✕</text>
          </view>
        </view>
        <text class="care-msg" user-select>{{ care.message }}</text>
        <view class="care-stats">
          <text class="care-stat">逾期 {{ care.stats.overdue }}</text>
          <text class="care-stat">今日 {{ care.stats.today }}</text>
          <text class="care-stat">近7日完成 {{ care.stats.doneWeek }}</text>
        </view>
        <text class="ai-badge">AI 生成</text>
      </view>

      <view v-if="error" class="error-bar">
        <text class="error-bar-text">{{ error }}</text>
      </view>

      <!-- 消息区 -->
      <scroll-view
        scroll-y
        class="msg-scroll"
        :scroll-into-view="scrollAnchor"
        scroll-with-animation
      >
        <view class="msg-inner">
          <GoalPlans v-if="goalPlanEnabled" ref="goalPlansRef" :session-id="currentSessionId" @error="fail" @session-created="currentSessionId = $event" />
          <view v-if="loadingMessages" class="hint">
            <text class="hint-text">正在翻旧账… 📖</text>
          </view>

          <view v-else-if="!hasRows" class="hint">
            <text class="hint-emoji">🎙️</text>
            <text class="hint-title">跟军师说句话</text>
            <text class="hint-text">
              它能查你的任务、翻知识库、动手建活改活。要动数据时会先报一声再干。
            </text>
          </view>

          <view
            v-for="(row, index) in rows"
            :id="`row-${index}`"
            :key="row.key"
            class="row"
            :class="row.kind === 'msg' && row.msg.role === 'user' ? 'row--right' : 'row--left'"
          >
            <!-- 工具行 -->
            <view v-if="row.kind === 'tool'" class="tool-line">
              <text class="tool-dot" :class="row.ok ? 'tool-dot--ok' : 'tool-dot--bad'">●</text>
              <text class="tool-name" user-select>{{ row.name }}</text>
              <text class="tool-brief" user-select>{{ row.brief }}</text>
            </view>

            <!-- 消息气泡 -->
            <view v-else class="bubble" :class="row.msg.role === 'user' ? 'bubble--user' : 'bubble--ai'">
              <text class="bubble-text" :class="{ 'bubble-text--mono': row.msg.role === 'assistant' }" user-select>{{
                row.msg.content || '军师正在动手…'
              }}</text>

              <!-- 流式光标 -->
              <text v-if="row.key === 'live-stream'" class="cursor">▍</text>

              <!-- 内联工具轨迹（assistant.toolCalls） -->
              <view v-if="row.traces.length > 0" class="traces">
                <view class="traces-head" @tap="toggleTrace(row.key)">
                  <text class="traces-toggle">{{ openTraces[row.key] ? '▾' : '▸' }}</text>
                  <text class="traces-count">工具轨迹 {{ row.traces.length }} 步</text>
                </view>
                <view v-if="openTraces[row.key]" class="traces-body">
                  <view v-for="(trace, ti) in row.traces" :key="`${row.key}-t${ti}`" class="trace-item">
                    <text class="tool-dot" :class="trace.ok ? 'tool-dot--ok' : 'tool-dot--bad'">●</text>
                    <text class="tool-name" user-select>{{ trace.name }}</text>
                    <text class="tool-brief" user-select>{{ traceText(trace) }}</text>
                  </view>
                </view>
              </view>

              <view class="bubble-foot">
                <text class="bubble-time">{{ formatTime(row.msg.createdAt) }}</text>
                <!-- 深度合成管理规定：AI 生成内容必须显式标注 -->
                <text v-if="row.msg.role === 'assistant'" class="ai-badge">AI 生成</text>
              </view>
            </view>
          </view>

          <!-- 流式中的实时工具事件 -->
          <view v-if="streaming && toolEvents.length > 0" class="live-tools">
            <view v-for="(evt, ei) in toolEvents" :key="`live-${ei}`" class="tool-line">
              <text class="tool-dot tool-dot--live">◐</text>
              <text class="tool-name">{{ evt.name }}</text>
              <text class="tool-brief">{{ evt.brief }}</text>
            </view>
          </view>

          <view v-if="costText || sessionCostText" class="cost">
            <text v-if="costText" class="cost-text">{{ costText }}</text>
            <text v-if="sessionCostText" class="cost-text">{{ sessionCostText }}</text>
          </view>

          <!-- 记忆区 -->
          <view class="memory">
            <view class="memory-head" @tap="toggleMemories">
              <text class="memory-toggle">{{ showMemories ? '▾' : '▸' }}</text>
              <text class="memory-title">军师记住的我（{{ memories.length }}）</text>
            </view>
            <view v-if="showMemories" class="memory-body">
              <text v-if="loadingMemories" class="hint-text">正在翻记忆… 🧠</text>
              <text v-else-if="memories.length === 0" class="hint-text">
                还没记住什么，多聊几句它会自动攒画像。
              </text>
              <view v-for="m in memories" :key="m.id" class="memory-item">
                <view class="chip chip--sm memory-kind">
                  <text>{{ kindLabel(m.kind) }}</text>
                </view>
                <text class="memory-content" user-select>{{ m.content }}</text>
                <view class="memory-del" @tap="handleDeleteMemory(m)">
                  <text class="memory-del-text">✕</text>
                </view>
              </view>
            </view>
          </view>
        </view>
      </scroll-view>

      <!-- 输入区 -->
      <view class="composer">
        <!-- 语音状态条 -->
        <view v-if="voiceRecording || voiceUploading" class="voice-bar">
          <text class="voice-text">
            {{ voiceUploading ? '军师听写中…' : `录音中 ${voiceSeconds}s / ${MAX_RECORD_SECONDS}s` }}
          </text>
          <view class="voice-track">
            <view class="voice-fill" :style="`width:${voicePercent}%`"></view>
          </view>
          <view class="btn btn--mini voice-cancel" @tap="cancelVoice">
            <text>取消</text>
          </view>
        </view>

        <view class="composer-row">
          <view v-if="goalPlanEnabled" class="btn btn--mini btn--pink" @tap="handleGoalPlan"><text>规划目标</text></view>
          <view
            class="mic"
            :class="{ 'mic--on': voiceRecording, 'mic--busy': voiceUploading || streaming }"
            @tap="handleMic"
          >
            <text class="mic-icon">🎙</text>
          </view>

          <textarea
            class="composer-input"
            :value="input"
            :maxlength="MSG_MAX"
            :disabled="streaming"
            :auto-height="true"
            :confirm-type="'send'"
            :show-confirm-bar="false"
            placeholder="跟军师说说…"
            placeholder-style="color:rgba(0,0,0,0.32);font-weight:700;"
            @input="onInput"
            @confirm="handleSend"
          />

          <view
            v-if="streaming"
            class="btn btn--mini btn--pink send-btn"
            @tap="handleStop"
          >
            <text>停</text>
          </view>
          <view
            v-else
            class="btn btn--mini btn--green send-btn"
            :class="{ 'btn--busy': !canSend }"
            @tap="handleSend"
          >
            <text>发送</text>
          </view>
        </view>

        <text class="composer-hint">{{ MSG_MAX }} 字上限 · 回车即发 · 军师回复由 AI 生成，请自行核实</text>
      </view>
    </template>
  </view>
</template>

<style scoped>
.chat {
  display: flex;
  flex-direction: column;
  height: 100vh;
  background: var(--paper);
}

/* 闸门 */
.gate-wrap {
  flex: 1;
  padding: 48rpx 28rpx;
}
.gate {
  background: var(--yellow);
}
.gate-text {
  display: block;
  font-size: 26rpx;
  font-weight: 700;
  margin-bottom: 22rpx;
}
.gate-btn {
  display: flex;
  width: 100%;
}

/* ---------------- 顶栏 ---------------- */
.topbar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 12rpx;
  padding: 18rpx 20rpx;
  background: #fff;
  border-bottom: 4rpx solid var(--ink);
  box-shadow: 0 6rpx 0 rgba(0, 0, 0, 0.08);
}
.topbar-title {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.topbar-name {
  font-family: var(--font-display);
  font-size: 30rpx;
  font-weight: 900;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.topbar-sub {
  font-size: 18rpx;
  font-weight: 700;
  opacity: 0.55;
}
.topbar-model {
  flex-shrink: 0;
  max-width: 200rpx;
  overflow: hidden;
}
.icon-btn--danger:active {
  background: var(--red);
  color: #fff;
}

/* ---------------- 关怀卡 ---------------- */
.care {
  flex-shrink: 0;
  position: relative;
  margin: 18rpx 20rpx 0;
  padding: 18rpx 20rpx 22rpx;
  background: var(--pink);
  border: 4rpx solid var(--ink);
  border-radius: 16rpx 6rpx 16rpx 6rpx;
  box-shadow: 6rpx 6rpx 0 var(--ink);
  animation: fadeIn 0.3s ease-out;
}
.care-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8rpx;
}
.care-title {
  font-size: 24rpx;
  font-weight: 900;
  letter-spacing: 2rpx;
  color: #fff;
}
.care-close {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 40rpx;
  height: 40rpx;
  background: #fff;
  border: 3rpx solid var(--ink);
  border-radius: 8rpx;
}
.care-close-text {
  font-size: 22rpx;
  font-weight: 900;
}
.care-msg {
  display: block;
  font-size: 26rpx;
  font-weight: 700;
  line-height: 1.7;
}
.care-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 10rpx;
  margin-top: 12rpx;
}
.care-stat {
  padding: 2rpx 12rpx;
  font-size: 20rpx;
  font-weight: 900;
  background: rgba(255, 255, 255, 0.85);
  border: 2rpx solid var(--ink);
  border-radius: 40rpx;
}

/* 错误条 */
.error-bar {
  flex-shrink: 0;
  margin: 16rpx 20rpx 0;
  padding: 12rpx 18rpx;
  background: var(--red);
  border: 3rpx solid var(--ink);
  border-radius: 10rpx;
}
.error-bar-text {
  font-size: 22rpx;
  font-weight: 900;
  color: #fff;
}

/* ---------------- 消息区 ---------------- */
.msg-scroll {
  flex: 1;
  height: 0;
}
.msg-inner {
  padding: 24rpx 20rpx 32rpx;
}

.hint {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12rpx;
  padding: 56rpx 24rpx;
  text-align: center;
}
.hint-emoji {
  font-size: 72rpx;
}
.hint-title {
  font-family: var(--font-display);
  font-size: 34rpx;
  font-weight: 900;
}
.hint-text {
  font-size: 24rpx;
  font-weight: 700;
  line-height: 1.8;
  opacity: 0.65;
}

.row {
  display: flex;
  margin-bottom: 22rpx;
}
.row--right {
  justify-content: flex-end;
}
.row--left {
  justify-content: flex-start;
}

/* 气泡 */
.bubble {
  position: relative;
  max-width: 82%;
  padding: 18rpx 20rpx 14rpx;
  border: 4rpx solid var(--ink);
  box-shadow: 6rpx 6rpx 0 var(--ink);
  animation: fadeIn 0.22s ease-out;
}
.bubble--user {
  background: var(--yellow);
  border-radius: 18rpx 18rpx 4rpx 18rpx;
}
.bubble--ai {
  background: #fff;
  border-radius: 18rpx 18rpx 18rpx 4rpx;
}
.bubble-text {
  font-size: 27rpx;
  font-weight: 700;
  line-height: 1.75;
  word-break: break-all;
}
/* <pre> 的替代：等宽 + 可选中复制 */
.bubble-text--mono {
  font-family: 'SFMono-Regular', Consolas, 'Courier New', monospace;
  font-size: 25rpx;
}
.cursor {
  font-size: 27rpx;
  font-weight: 900;
  animation: blink 0.9s steps(1) infinite;
}
@keyframes blink {
  0%, 50% { opacity: 1; }
  51%, 100% { opacity: 0; }
}

.bubble-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10rpx;
  margin-top: 10rpx;
}
.bubble-time {
  font-size: 18rpx;
  font-weight: 700;
  opacity: 0.45;
}

/* AI 生成标注：深度合成管理规定的硬性要求 */
.ai-badge {
  flex-shrink: 0;
  padding: 2rpx 10rpx;
  font-size: 18rpx;
  font-weight: 900;
  letter-spacing: 1rpx;
  color: #fff;
  background: var(--ink);
  border-radius: 4rpx;
}

/* 工具轨迹 */
.traces {
  margin-top: 12rpx;
  border-top: 3rpx dashed rgba(0, 0, 0, 0.2);
  padding-top: 10rpx;
}
.traces-head {
  display: flex;
  align-items: center;
  gap: 8rpx;
}
.traces-toggle {
  font-size: 20rpx;
  font-weight: 900;
}
.traces-count {
  font-size: 20rpx;
  font-weight: 900;
  opacity: 0.65;
}
.traces-body {
  display: flex;
  flex-direction: column;
  gap: 8rpx;
  margin-top: 10rpx;
}
.trace-item {
  display: flex;
  align-items: flex-start;
  gap: 8rpx;
}

.tool-line {
  display: flex;
  align-items: flex-start;
  gap: 8rpx;
  width: 100%;
  padding: 8rpx 14rpx;
  background: rgba(0, 0, 0, 0.06);
  border-left: 6rpx solid var(--ink);
  border-radius: 4rpx;
  box-sizing: border-box;
}
.tool-dot {
  flex-shrink: 0;
  font-size: 18rpx;
  line-height: 1.6;
}
.tool-dot--ok { color: var(--green); }
.tool-dot--bad { color: var(--red); }
.tool-dot--live { color: var(--blue); }
.tool-name {
  flex-shrink: 0;
  font-family: 'SFMono-Regular', Consolas, 'Courier New', monospace;
  font-size: 20rpx;
  font-weight: 900;
}
.tool-brief {
  flex: 1;
  min-width: 0;
  font-size: 20rpx;
  font-weight: 700;
  opacity: 0.7;
  word-break: break-all;
}

.live-tools {
  display: flex;
  flex-direction: column;
  gap: 8rpx;
  margin-bottom: 22rpx;
}

/* 费用 */
.cost {
  display: flex;
  flex-direction: column;
  gap: 4rpx;
  padding: 12rpx 16rpx;
  margin-bottom: 20rpx;
  background: var(--ink);
  border-radius: 10rpx;
}
.cost-text {
  font-size: 20rpx;
  font-weight: 700;
  color: var(--yellow);
}

/* 记忆 */
.memory {
  padding: 16rpx 18rpx;
  background: var(--card-bg);
  border: 4rpx solid var(--ink);
  border-radius: 14rpx 6rpx 14rpx 6rpx;
}
.memory-head {
  display: flex;
  align-items: center;
  gap: 10rpx;
}
.memory-toggle {
  font-size: 22rpx;
  font-weight: 900;
}
.memory-title {
  font-size: 24rpx;
  font-weight: 900;
}
.memory-body {
  display: flex;
  flex-direction: column;
  gap: 12rpx;
  margin-top: 14rpx;
}
.memory-item {
  display: flex;
  align-items: flex-start;
  gap: 10rpx;
}
.memory-kind {
  flex-shrink: 0;
}
.memory-content {
  flex: 1;
  min-width: 0;
  font-size: 22rpx;
  font-weight: 700;
  line-height: 1.6;
  word-break: break-all;
}
.memory-del {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 40rpx;
  height: 40rpx;
  background: #fff;
  border: 3rpx solid var(--ink);
  border-radius: 8rpx;
}
.memory-del-text {
  font-size: 20rpx;
  font-weight: 900;
}

/* ---------------- 输入区 ---------------- */
.composer {
  flex-shrink: 0;
  padding: 16rpx 20rpx 24rpx;
  background: #fff;
  border-top: 4rpx solid var(--ink);
}
.voice-bar {
  display: flex;
  align-items: center;
  gap: 12rpx;
  padding: 10rpx 14rpx;
  margin-bottom: 12rpx;
  background: var(--blue);
  border: 3rpx solid var(--ink);
  border-radius: 10rpx;
}
.voice-text {
  flex-shrink: 0;
  font-size: 20rpx;
  font-weight: 900;
  color: #fff;
}
.voice-track {
  flex: 1;
  height: 12rpx;
  background: rgba(255, 255, 255, 0.4);
  border-radius: 20rpx;
  overflow: hidden;
}
.voice-fill {
  height: 12rpx;
  background: var(--yellow);
}
.voice-cancel {
  flex-shrink: 0;
  background: #fff;
}

.composer-row {
  display: flex;
  align-items: flex-end;
  gap: 12rpx;
}
.mic {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 76rpx;
  height: 76rpx;
  background: var(--card-bg);
  border: 4rpx solid var(--ink);
  border-radius: 50%;
  box-shadow: 4rpx 4rpx 0 var(--ink);
}
.mic:active {
  transform: translate(2rpx, 2rpx);
  box-shadow: 0 0 0 var(--ink);
}
.mic--on {
  background: var(--red);
  animation: shake 0.6s ease-in-out infinite;
}
.mic--busy {
  opacity: 0.5;
}
.mic-icon {
  font-size: 32rpx;
}

.composer-input {
  flex: 1;
  min-width: 0;
  max-height: 200rpx;
  padding: 16rpx 18rpx;
  font-size: 27rpx;
  font-weight: 700;
  line-height: 1.6;
  background: var(--paper);
  border: 4rpx solid var(--ink);
  border-radius: 14rpx 6rpx 14rpx 6rpx;
  box-sizing: border-box;
}
.send-btn {
  flex-shrink: 0;
  height: 76rpx;
  padding: 0 26rpx;
}

.btn--busy {
  opacity: 0.45;
}

.composer-hint {
  display: block;
  margin-top: 10rpx;
  font-size: 18rpx;
  font-weight: 700;
  opacity: 0.45;
  text-align: center;
}
</style>
