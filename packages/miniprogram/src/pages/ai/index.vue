<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { aiApi, ApiError, getAdapter, isUnauthorizedError, kbApi } from '@todo/api-core';
import type { AiParseResult, TodayFocusResult, WeeklyReviewResult } from '@todo/api-core';
import type { Priority } from '@todo/shared';

import MemeToast from '@/components/MemeToast.vue';
import PrivacyDialog from '@/components/PrivacyDialog.vue';
import { useAiDrafts } from '@/composables/useAiDrafts';
import { useAuth } from '@/composables/useAuth';
import { useProfile } from '@/composables/useProfile';
import { useTasks } from '@/composables/useTasks';
import { useVoiceInput } from '@/composables/useVoiceInput';
import { compressImage } from '@/utils/imageCompress';
import { safeSlice } from '@/utils/safeSlice';
import { estimateAudioCost, formatCny } from '@/utils/tokenBudget';

/* ---------------- 契约 ---------------- */

const TEXT_MAX = 2000;
const KB_CONTENT_MAX = 2000;
/** 模型档位持久化 key（浏览器 localStorage → uni storage） */
const MODEL_STORAGE_KEY = 'niuma-ai-models';

/* ---------------- 全局态 ---------------- */

const { user, checkSession, markLoggedOut } = useAuth();
const { profile, fetchProfile, setApiKey, markAiKeyMissing } = useProfile();
const { tasks, displayTasks, aiRankingActive, fetchTasks, applyAiRanking } = useTasks();

const toastMessage = ref('');
const toastKey = ref(0);

function say(message: string): void {
  toastMessage.value = message;
  toastKey.value += 1;
}

function goLogin(): void {
  uni.switchTab({ url: '/pages/index/index' });
}

function sessionExpired(): void {
  markLoggedOut();
  say('登录已失效，先回首页打卡 🕐');
  goLogin();
}

function goApiKey(): void {
  uni.navigateTo({ url: '/subpkg-settings/apikey' });
}

/** 统一错误出口：401 回登录态；402/钥匙失效 → 标记缺失 + 引导配钥匙；其余梗语 toast */
function fail(err: unknown): void {
  if (isUnauthorizedError(err)) {
    sessionExpired();
    return;
  }
  if (err instanceof ApiError && err.code === 'AI_KEY_REQUIRED') {
    markAiKeyMissing();
    say(err.message || '军师没钥匙，先配一把 🔑');
    void focusGuide();
    return;
  }
  if (err instanceof ApiError && err.code === 'AI_KEY_INVALID') {
    markAiKeyMissing();
    say('密钥被上游拒了，已失效或欠费，重配一把 🔑');
    void focusGuide();
    return;
  }
  say(err instanceof Error && err.message ? err.message : '军师翻车了，稍后再试 🫠');
}

/* ---------------- 无钥匙引导卡 ---------------- */

/** 引导卡可见性：档案就绪且未配置钥匙；配置成功后自动消失 */
const keyGuideVisible = computed(() => profile.value !== null && !profile.value.aiKey.configured);

/** scrollIntoView 替代：scroll-view 的 scroll-into-view 只认 id，重复触发要先清空再回填 */
const scrollTarget = ref('');
const guideFlash = ref(false);

async function focusGuide(): Promise<void> {
  scrollTarget.value = '';
  await nextTick();
  scrollTarget.value = 'ai-keyguide';
  guideFlash.value = true;
  setTimeout(() => {
    guideFlash.value = false;
  }, 1400);
}

/** 没钥匙时拦截主操作：聚焦高亮引导卡 + toast（不发注定 402 的请求） */
function guardKey(): boolean {
  if (!keyGuideVisible.value) return false;
  say('先给军师钥匙再开工 🔑');
  void focusGuide();
  return true;
}

const guideKeyInput = ref('');
const guideKeyMasked = ref(true);
const guideKeySaving = ref(false);
const guideKeyError = ref('');

/** 引导卡内嵌保存：后端实测通过才生效，成功后 profile 更新 → 引导卡消失 */
async function handleGuideSaveKey(): Promise<void> {
  const key = guideKeyInput.value.trim();
  if (!key) {
    guideKeyError.value = '先贴上密钥，军师才能开工 🔑';
    return;
  }
  guideKeySaving.value = true;
  guideKeyError.value = '';
  try {
    const info = await setApiKey(key);
    guideKeyInput.value = '';
    uni.vibrateShort({ type: 'medium', fail: () => {} });
    say(`钥匙已上岗（${info.masked ?? '已配置'}），军师开工 🔑`);
  } catch (err) {
    if (isUnauthorizedError(err)) {
      sessionExpired();
      return;
    }
    if (err instanceof ApiError && err.status === 400) guideKeyError.value = '密钥无效，去百炼控制台核对一下 🔍';
    else if (err instanceof ApiError && err.status === 502) guideKeyError.value = '连不上百炼，稍后再试 🌪️';
    else if (err instanceof ApiError && err.status === 503) guideKeyError.value = '服务端没配加密密钥，钥匙没处放 🔧';
    else guideKeyError.value = err instanceof Error && err.message ? err.message : '钥匙交接翻车了 🫠';
  } finally {
    guideKeySaving.value = false;
  }
}

/* ---------------- 模型选择（uni storage 持久化） ---------------- */

const textOptions = ref<string[]>([]);
const visionOptions = ref<string[]>([]);
const textModel = ref('');
const visionModel = ref('');
const modelsReady = ref(false);

function readStoredModels(): { text?: string; vision?: string } {
  try {
    const obj: unknown = uni.getStorageSync(MODEL_STORAGE_KEY);
    if (obj && typeof obj === 'object') return obj as { text?: string; vision?: string };
    if (typeof obj === 'string' && obj) return JSON.parse(obj) as { text?: string; vision?: string };
    return {};
  } catch {
    return {};
  }
}

function writeStoredModels(): void {
  try {
    uni.setStorageSync(MODEL_STORAGE_KEY, JSON.stringify({ text: textModel.value, vision: visionModel.value }));
  } catch {
    // 存储写满等小概率失败：忽略，下次再存
  }
}

async function loadModels(): Promise<void> {
  try {
    const catalog = await aiApi.models();
    textOptions.value = catalog.text.options;
    visionOptions.value = catalog.vision.options;
    // 存储值必须在白名单内，否则回落默认档（后端额度切换时默认档会变）
    const stored = readStoredModels();
    textModel.value =
      typeof stored.text === 'string' && catalog.text.options.includes(stored.text)
        ? stored.text
        : catalog.text.default;
    visionModel.value =
      typeof stored.vision === 'string' && catalog.vision.options.includes(stored.vision)
        ? stored.vision
        : catalog.vision.default;
    modelsReady.value = true;
  } catch (err) {
    // 模型清单拉不到不阻断使用：不传 model，走后端默认档
    if (isUnauthorizedError(err)) sessionExpired();
  }
}

// 选项就绪后才开始持久化，避免把空值写进 storage
watch([textModel, visionModel], () => {
  if (!modelsReady.value) return;
  writeStoredModels();
});

function textModelParam(): string | undefined {
  return textModel.value || undefined;
}

function visionModelParam(): string | undefined {
  return visionModel.value || undefined;
}

function indexOfModel(list: string[], model: string): number {
  const i = list.indexOf(model);
  return i >= 0 ? i : 0;
}

function onTextModelChange(e: any): void {
  const next = textOptions.value[Number(e.detail.value)];
  if (next) textModel.value = next;
}

function onVisionModelChange(e: any): void {
  const next = visionOptions.value[Number(e.detail.value)];
  if (next) visionModel.value = next;
}

/* ---------------- 作战频道（tab） ---------------- */

type AiTab = 'text' | 'image' | 'rank';
const tab = ref<AiTab>('text');

/* ---------------- 草稿（useAiDrafts 单例） ---------------- */

const {
  drafts,
  reply,
  dropped,
  submitting,
  submittable,
  load: loadDrafts,
  setTitle,
  setPriority,
  setDueDate,
  toggleChecked,
  remove: removeDraft,
  stamp,
  isCurrent,
  submitChecked,
} = useAiDrafts();

const priorityOptions: Array<{ value: Priority; label: string }> = [
  { value: 'high', label: '高' },
  { value: 'medium', label: '中' },
  { value: 'low', label: '低' },
];
const priorityLabels = priorityOptions.map((p) => `${p.label}优先级`);

function priorityIndexOf(value: Priority): number {
  const i = priorityOptions.findIndex((p) => p.value === value);
  return i >= 0 ? i : 1;
}

function priorityLabelOf(value: Priority): string {
  return priorityLabels[priorityIndexOf(value)];
}

function onDraftTitle(key: number, e: any): void {
  setTitle(key, String(e.detail.value ?? ''));
}

function onDraftPriority(key: number, e: any): void {
  const next = priorityOptions[Number(e.detail.value)];
  if (next) setPriority(key, next.value);
}

function onDraftDue(key: number, e: any): void {
  setDueDate(key, String(e.detail.value ?? ''));
}

/* ---------------- 嘴上说说（文本拆解） ---------------- */

const textInput = ref('');
const parsing = ref(false);

async function handleParseText(): Promise<void> {
  if (guardKey()) return;
  const text = textInput.value.trim();
  if (!text) {
    say('先说点什么，军师才能拆活 🗣️');
    return;
  }
  parsing.value = true;
  // 代际守卫：await 前取代际，期间账号切换（清零推进代际）则返回后整体丢弃
  const gen = stamp();
  try {
    const result = await aiApi.parseText({ text, model: textModelParam() });
    if (!isCurrent(gen)) return;
    loadDrafts(result.items, result.reply, result.dropped);
    textInput.value = '';
    uni.vibrateShort({ type: 'light', fail: () => {} });
    if (result.items.length === 0) say('军师没从里面拆出活来，换个说法再试 🤔');
    else say(`军师拆出 ${result.items.length} 条活，确认后上架 🧨`);
  } catch (err) {
    fail(err);
  } finally {
    parsing.value = false;
  }
}

/* ---------------- 语音转写（useVoiceInput） ---------------- */

const {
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
  MAX_RECORD_SECONDS,
} = useVoiceInput();

const voiceRecording = computed(() => voiceStatus.value === 'recording');
const voiceUploading = computed(() => voiceStatus.value === 'uploading');

const micLabel = computed(() => {
  if (voiceUploading.value) return '军师听写中…';
  if (voiceRecording.value) return `正在录音 ${voiceSeconds.value}s，点一下收针`;
  return '语音说一段，军师替你转文字';
});

/** 录音进度条（0-100%） */
const voicePercent = computed(() =>
  Math.min(100, Math.round((voiceSeconds.value / MAX_RECORD_SECONDS) * 100)),
);

/** 语音识别费用提示（纯前端牌价换算，不触网） */
const voiceCostText = computed(() => {
  if (voiceSeconds.value <= 0) return '';
  const { cny, estimated } = estimateAudioCost(voiceSeconds.value);
  if (cny <= 0) return '';
  return `识别约 ${formatCny(cny)}${estimated ? '（估）' : ''}`;
});

function handleMic(): void {
  if (micDisabled.value) return;
  if (voiceRecording.value) {
    void stopVoice();
    return;
  }
  void startVoice();
}

/** 识别结果只填进输入框（绝不自动发送）：让用户改完再拆，超长按 TEXT_MAX 截断 */
watch(voiceTranscript, (text) => {
  if (text === null) return;
  textInput.value = safeSlice(textInput.value + text, TEXT_MAX);
  consumeTranscript();
  say('听写完毕，改两笔再让军师拆 ✍️');
});

/** 语音失败统一交给 fail() 分流：402 弹钥匙引导、其余 toast 提示改手输 */
watch(voiceLastError, (err) => {
  if (!err) return;
  consumeError();
  fail(err);
});

/* ---------------- 有图有真相（识图） ---------------- */

const imageBusy = ref(false);
const imagePreview = ref('');
const imageStatus = ref('');
/** 三期：最近一次识图读出的文字全文（非空才亮「存入知识库」） */
const lastReadText = ref('');
const kbSavingText = ref(false);

function pickMediaImage(): Promise<string | null> {
  return new Promise((resolve, reject) => {
    uni.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sizeType: ['compressed'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        const file = res.tempFiles?.[0];
        resolve(file?.tempFilePath ?? null);
      },
      fail: (err) => {
        const msg = (err as { errMsg?: string })?.errMsg ?? '';
        if (msg.includes('cancel')) {
          resolve(null);
          return;
        }
        reject(new Error(msg || '选图翻车了'));
      },
    });
  });
}

async function handlePickImage(): Promise<void> {
  if (imageBusy.value) return;
  try {
    const src = await pickMediaImage();
    if (!src) return;
    imageBusy.value = true;
    imageStatus.value = '压图中，省点流量…';
    // 换图即作废上一张的识图文字，杜绝旧 readText 误入库
    lastReadText.value = '';
    const compressed = await compressImage(src, 80).catch(() => src);
    imagePreview.value = compressed;
    imageStatus.value = '';
  } catch (err) {
    imageStatus.value = '';
    fail(err);
  } finally {
    imageBusy.value = false;
  }
}

/** 上传识别：multipart 到 /api/ai/parse-image-upload（避免 base64 塞 JSON body） */
async function handleParseImage(): Promise<void> {
  if (guardKey()) return;
  if (!imagePreview.value) {
    say('先交一张图，军师才能开眼 👀');
    return;
  }
  imageBusy.value = true;
  imageStatus.value = '军师开眼读图中…';
  const gen = stamp();
  try {
    const result = await getAdapter().upload('/api/ai/parse-image-upload', imagePreview.value, 'image');
    if (result.statusCode >= 400) {
      const body = result.data as { error?: string; code?: string } | undefined;
      throw new ApiError(body?.error ?? `识图失败（${result.statusCode}）`, result.statusCode, body?.code);
    }
    const parsed = result.data as AiParseResult;
    if (!isCurrent(gen)) return;
    loadDrafts(parsed.items ?? [], parsed.reply ?? '', parsed.dropped ?? 0);
    lastReadText.value =
      typeof parsed.readText === 'string' && parsed.readText.trim() ? parsed.readText.trim() : '';
    imageStatus.value = '';
    imagePreview.value = '';
    uni.vibrateShort({ type: 'light', fail: () => {} });
    if ((parsed.items?.length ?? 0) === 0) say('军师看图没拆出活来，换张再试 🖼️');
    else say(`军师看图拆出 ${parsed.items.length} 条活 👀`);
  } catch (err) {
    imageStatus.value = '';
    fail(err);
  } finally {
    imageBusy.value = false;
  }
}

/** 识图全文存进知识库：入库前裁到上限，截断时提示注明 */
async function handleSaveReadText(): Promise<void> {
  const raw = lastReadText.value;
  if (!raw || kbSavingText.value) return;
  const truncated = raw.length > KB_CONTENT_MAX;
  kbSavingText.value = true;
  try {
    await kbApi.create({ source: 'image', content: safeSlice(raw, KB_CONTENT_MAX) });
    uni.vibrateShort({ type: 'light', fail: () => {} });
    say(
      truncated
        ? `图上文字已存进知识库（超长截了前 ${KB_CONTENT_MAX} 字）📚`
        : '图上文字已存进知识库，军师又攒一笔 📚',
    );
    lastReadText.value = '';
  } catch (err) {
    fail(err);
  } finally {
    kbSavingText.value = false;
  }
}

/* ---------------- 军师排班 ---------------- */

const ranking = ref<Array<{ id: string; reason: string }>>([]);
const rankTruncated = ref(false);
const rankingLoading = ref(false);

const titleById = computed(() => new Map(tasks.value.map((t) => [t.id, t.title])));

async function handleRank(): Promise<void> {
  if (guardKey()) return;
  rankingLoading.value = true;
  ranking.value = [];
  rankTruncated.value = false;
  try {
    const result = await aiApi.rank({ model: textModelParam() });
    ranking.value = result.ranking;
    rankTruncated.value = result.truncated;
    uni.vibrateShort({ type: 'light', fail: () => {} });
    if (result.ranking.length === 0) say('没有未完成的活，军师无班可排 🏖️');
  } catch (err) {
    fail(err);
  } finally {
    rankingLoading.value = false;
  }
}

function applyRanking(): void {
  if (ranking.value.length === 0) return;
  applyAiRanking(ranking.value.map((r) => r.id));
  uni.vibrateShort({ type: 'medium', fail: () => {} });
  say('照军师的顺序排好了，本页即刻生效 🫡');
}

function clearRanking(): void {
  applyAiRanking([]);
  ranking.value = [];
  say('已还原成你自己的排序 ↩️');
}

/* ---------------- 今日聚焦与每周复盘 ---------------- */

const focusResult = ref<TodayFocusResult | null>(null);
const focusLoading = ref(false);
const reviewResult = ref<WeeklyReviewResult | null>(null);
const reviewLoading = ref(false);

async function handleTodayFocus(): Promise<void> {
  if (focusLoading.value) return;
  focusLoading.value = true;
  try {
    focusResult.value = await aiApi.todayFocus();
  } catch (err) {
    fail(err);
  } finally {
    focusLoading.value = false;
  }
}

async function handleWeeklyReview(): Promise<void> {
  if (reviewLoading.value) return;
  reviewLoading.value = true;
  try {
    reviewResult.value = await aiApi.weeklyReview({ saveMemory: true });
  } catch (err) {
    fail(err);
  } finally {
    reviewLoading.value = false;
  }
}

/* ---------------- 一键上架 ---------------- */

async function handleSubmitDrafts(): Promise<void> {
  // 上架只调 taskApi.batch，不消费 AI 钥匙 → 不挂钥匙锁（删钥匙不得锁死既有草稿）
  try {
    const count = await submitChecked();
    if (count > 0) {
      uni.vibrateShort({ type: 'heavy', fail: () => {} });
      say(`${count} 条活已上架，回首页开干 📦`);
      void fetchTasks({ completed: false }).catch(() => {});
    } else {
      say('没有可上架的草稿：勾几条标题非空的吧 ✅');
    }
  } catch (err) {
    fail(err);
  }
}

/* ---------------- 麦克风闸门 ---------------- */

/**
 * 军师正忙（拆活 / 识图 / 排班）或正在听写时不给点麦克风，
 * 避免两路上游请求打架。声明必须晚于 imageBusy / rankingLoading。
 */
const micDisabled = computed(
  () => parsing.value || imageBusy.value || rankingLoading.value || voiceUploading.value,
);

/* ---------------- 生命周期 ---------------- */

async function bootstrap(): Promise<void> {
  if (!user.value) {
    await checkSession().catch(() => {});
  }
  if (!user.value) return;
  if (!profile.value) await fetchProfile().catch(() => {});
  if (!modelsReady.value) await loadModels();
  await fetchTasks({ completed: false }).catch((err: unknown) => {
    if (isUnauthorizedError(err)) sessionExpired();
  });
}

onShow(() => {
  void bootstrap();
});

onBeforeUnmount(() => {
  // 离开页面时若还在录音：立刻释放麦克风，不产生任何请求
  resetVoice();
});
</script>

<template>
  <view class="ai-page">
    <MemeToast v-if="toastMessage" :key="toastKey" :message="toastMessage" @close="toastMessage = ''" />
    <!-- Spec 5.2：拆活/识图/语音都要碰隐私接口，进页面先过一道授权 -->
    <PrivacyDialog scene="AI 军师" />

    <!-- 未登录闸门 -->
    <view v-if="!user" class="card ai-gate">
      <text class="ai-gate-emoji">🪖</text>
      <text class="ai-gate-title">军师只给打卡的牛马出主意</text>
      <text class="ai-gate-sub">先回首页登录，再回来听计</text>
      <view class="btn btn--yellow ai-gate-btn" @tap="goLogin()">
        <text>去打卡 🕐</text>
      </view>
    </view>

    <scroll-view v-else scroll-y class="ai-scroll" :scroll-into-view="scrollTarget" scroll-with-animation>
      <view class="ai-content">
        <!-- 作战室招牌 -->
        <view class="ai-hero">
          <view class="ai-hero-sticker">
            <text>AI 生成 · 需确认</text>
          </view>
          <text class="ai-hero-title">牛马军师</text>
          <text class="ai-hero-sub">拆活 · 识图 · 排班 — 出主意不背锅 🧠</text>
        </view>

        <!-- 无钥匙引导卡 -->
        <view v-if="keyGuideVisible" id="ai-keyguide" class="ai-keyguide" :class="{ flash: guideFlash }">
          <text class="ai-keyguide-title">军师要你自己的钥匙 🔑</text>
          <text class="ai-keyguide-text">
            拆解/识图/排班/检索都走你的百炼额度：贴上 sk- 密钥即时验证、加密存放，也可去「我的 → API Key」统一管理。
          </text>
          <view class="ai-keyguide-row">
            <input
              v-model="guideKeyInput"
              class="input ai-keyguide-input"
              type="text"
              :password="guideKeyMasked"
              :maxlength="128"
              placeholder="sk- 开头的百炼密钥"
              :disabled="guideKeySaving"
              @confirm="handleGuideSaveKey()"
            />
            <view class="icon-btn" @tap="guideKeyMasked = !guideKeyMasked">
              <text>{{ guideKeyMasked ? '👁️' : '🙈' }}</text>
            </view>
          </view>
          <text v-if="guideKeyError" class="ai-keyguide-error">💥 {{ guideKeyError }}</text>
          <view class="ai-keyguide-actions">
            <view class="btn btn--green" @tap="handleGuideSaveKey()">
              <text>{{ guideKeySaving ? '军师验钥匙中…' : '保存开工 🔍' }}</text>
            </view>
            <view class="btn btn--mini btn--blue" @tap="goApiKey()">
              <text>去设置中心 ⚙️</text>
            </view>
          </view>
        </view>

        <!-- 模型档位 -->
        <view class="card ai-models">
          <view class="ai-model">
            <text class="ai-model-label">📝 文本模型</text>
            <picker
              mode="selector"
              :range="textOptions"
              :value="indexOfModel(textOptions, textModel)"
              :disabled="!modelsReady"
              @change="onTextModelChange"
            >
              <view class="ai-select">
                <text>{{ textModel || (modelsReady ? '选一个' : '拉取中…') }}</text>
                <text class="ai-select-caret">▾</text>
              </view>
            </picker>
          </view>
          <view class="ai-model">
            <text class="ai-model-label">👁️ 视觉模型</text>
            <picker
              mode="selector"
              :range="visionOptions"
              :value="indexOfModel(visionOptions, visionModel)"
              :disabled="!modelsReady"
              @change="onVisionModelChange"
            >
              <view class="ai-select">
                <text>{{ visionModel || (modelsReady ? '选一个' : '拉取中…') }}</text>
                <text class="ai-select-caret">▾</text>
              </view>
            </picker>
          </view>
          <text class="ai-model-hint">额度紧张时换个档位再试，军师不挑 🍚</text>
        </view>

        <!-- 频道切换 -->
        <view class="ai-tabs">
          <view class="ai-tab ai-tab--text" :class="{ active: tab === 'text' }" @tap="tab = 'text'">
            <text>嘴上说说</text>
          </view>
          <view class="ai-tab ai-tab--image" :class="{ active: tab === 'image' }" @tap="tab = 'image'">
            <text>有图有真相</text>
          </view>
          <view class="ai-tab ai-tab--rank" :class="{ active: tab === 'rank' }" @tap="tab = 'rank'">
            <text>军师排班</text>
          </view>
        </view>

        <!-- 嘴上说说 -->
        <view v-if="tab === 'text'" class="card ai-panel">
          <textarea
            v-model="textInput"
            class="input ai-textarea"
            :maxlength="TEXT_MAX"
            placeholder="把碎碎念倒进来：'明天交周报，周三前给客户回邮件，还有牙医预约…'"
            :disabled="parsing"
          />
          <view class="ai-text-foot">
            <text class="ai-count" :class="{ over: textInput.length >= TEXT_MAX }">
              {{ textInput.length }}/{{ TEXT_MAX }}
            </text>
            <view
              class="btn btn--yellow"
              :class="{ 'ai-disabled': keyGuideVisible || parsing }"
              @tap="handleParseText()"
            >
              <text>{{ parsing ? '军师掐指一算…' : '军师拆活 🧨' }}</text>
            </view>
          </view>

          <!-- 语音转写 -->
          <view class="ai-voice">
            <view
              class="btn btn--pink ai-mic"
              :class="{ recording: voiceRecording, uploading: voiceUploading, 'ai-disabled': micDisabled }"
              @tap="handleMic()"
            >
              <text>{{ voiceUploading ? '⏳' : voiceRecording ? '⏹' : '🎤' }}</text>
            </view>
            <view class="ai-voice-body">
              <text class="ai-voice-label">{{ micLabel }}</text>
              <view v-if="voiceRecording" class="ai-voice-bar">
                <view class="ai-voice-fill" :style="{ width: voicePercent + '%' }"></view>
              </view>
              <text v-if="voiceCostText" class="ai-voice-cost">💸 {{ voiceCostText }}</text>
            </view>
            <view v-if="voiceRecording" class="btn btn--mini" @tap="cancelVoice()">
              <text>取消 ✕</text>
            </view>
          </view>
          <text v-if="voiceErrorText" class="ai-voice-error">🎙️ {{ voiceErrorText }}</text>
        </view>

        <!-- 有图有真相 -->
        <view v-else-if="tab === 'image'" class="card ai-panel">
          <view class="ai-pick" :class="{ busy: imageBusy }" @tap="handlePickImage()">
            <image v-if="imagePreview" class="ai-thumb" :src="imagePreview" mode="aspectFit" />
            <text v-else class="ai-pick-text">📷 点这里交图（JPEG / PNG，压缩后上传）</text>
          </view>
          <text v-if="imageStatus" class="ai-status">{{ imageStatus }}</text>
          <view
            class="btn btn--blue ai-full"
            :class="{ 'ai-disabled': keyGuideVisible || imageBusy || !imagePreview }"
            @tap="handleParseImage()"
          >
            <text>{{ imageBusy ? '军师开眼读图中…' : '军师识图 🔍' }}</text>
          </view>
          <!-- 三期：识图读出文字时提供一键存入知识库 -->
          <view v-if="lastReadText" class="ai-readtext">
            <view class="ai-readtext-head">
              <text class="ai-readtext-label">图上文字（{{ lastReadText.length }} 字）</text>
              <text class="ai-badge">AI 生成</text>
            </view>
            <text class="ai-readtext-body" user-select>{{ safeSlice(lastReadText, 300) }}{{ lastReadText.length > 300 ? '…' : '' }}</text>
            <view class="btn btn--mini btn--green" @tap="handleSaveReadText()">
              <text>{{ kbSavingText ? '军师誊抄入库中…' : '存入知识库 📚' }}</text>
            </view>
          </view>
        </view>

        <!-- 军师排班 -->
        <view v-else class="card ai-panel">
          <text class="ai-panel-note">
            军师读你未完成的 {{ tasks.length }} 条活，按「要紧程度」给出顺序与理由。
          </text>
          <view
            class="btn btn--pink ai-full"
            :class="{ 'ai-disabled': keyGuideVisible || rankingLoading }"
            @tap="handleRank()"
          >
            <text>{{ rankingLoading ? '军师掐指一算…' : '军师排个序 🎲' }}</text>
          </view>

          <text v-if="aiRankingActive" class="ai-rank-active">🪄 军师排班生效中（本页预览），点「还原」即恢复</text>
          <text v-if="rankTruncated" class="ai-rank-note">活太多（&gt;60 条），军师只排了最要紧的前 60 条 🧮</text>

          <view v-if="ranking.length" class="ai-caution">
            <text class="ai-caution-text">⚠️ 排序由 AI 生成，请确认后采纳</text>
          </view>

          <view v-if="ranking.length" class="rank-list">
            <view
              v-for="(entry, idx) in ranking"
              :key="entry.id"
              class="rank-card"
              :style="{ animationDelay: (idx % 8) * 40 + 'ms' }"
            >
              <text class="rank-no">{{ idx + 1 }}</text>
              <view class="rank-body">
                <text class="rank-title">{{ titleById.get(entry.id) ?? '（这活已不在列表）' }}</text>
                <text class="rank-reason">{{ entry.reason }}</text>
              </view>
            </view>
          </view>

          <view v-if="ranking.length" class="ai-btn-row">
            <view class="btn btn--green ai-flex1" @tap="applyRanking()">
              <text>照此执行 🫡</text>
            </view>
            <view v-if="aiRankingActive" class="btn ai-flex1" @tap="clearRanking()">
              <text>还原排序 ↩️</text>
            </view>
          </view>

          <!-- 生效后的实际顺序预览 -->
          <view v-if="aiRankingActive" class="rank-preview">
            <text class="rank-preview-title">当前顺序（{{ displayTasks.length }}）</text>
            <view v-for="(t, idx) in displayTasks" :key="t.id" class="rank-preview-row">
              <text class="rank-preview-no">{{ idx + 1 }}</text>
              <text class="rank-preview-name">{{ t.title }}</text>
            </view>
          </view>

          <view class="dashed-sep"></view>
          <view class="ai-btn-row">
            <view class="btn btn--yellow ai-flex1" @tap="handleTodayFocus()">
              <text>{{ focusLoading ? '推算中…' : '今日三件事 🎯' }}</text>
            </view>
            <view class="btn btn--blue ai-flex1" @tap="handleWeeklyReview()">
              <text>{{ reviewLoading ? '生成中…' : '本周复盘 📊' }}</text>
            </view>
          </view>

          <view v-if="focusResult" class="rank-preview">
            <text class="rank-preview-title">{{ focusResult.aiGenerated ? 'AI 生成内容 · 请核实' : '智能规则排班' }} · {{ focusResult.summary }}</text>
            <view v-for="(it, idx) in focusResult.items" :key="it.taskId" class="rank-preview-row">
              <text class="rank-preview-no">{{ idx + 1 }}</text>
              <text class="rank-preview-name">{{ it.title }}（{{ it.nextStep }}）</text>
            </view>
          </view>

          <view v-if="reviewResult" class="rank-preview">
            <text class="rank-preview-title">{{ reviewResult.aiGenerated ? 'AI 生成周复盘' : '数据周复盘' }} · {{ reviewResult.summary }}</text>
            <text class="ai-panel-note">完成 {{ reviewResult.stats.completedOnce }} 项 · 打卡 {{ reviewResult.stats.dailyCheckins }} 项</text>
          </view>
        </view>

        <!-- 草稿清单：拆解/识图共用 -->
        <view v-if="tab !== 'rank' && drafts.length" class="card ai-drafts">
          <view class="ai-caution">
            <text class="ai-caution-text">⚠️ 由 AI 生成，请确认后采纳</text>
          </view>
          <view class="ai-draft-head">
            <text class="section-title">军师拆出的活（{{ drafts.length }}）</text>
            <text class="ai-badge">AI 生成</text>
          </view>
          <text v-if="reply" class="ai-reply">💬 {{ reply }}</text>
          <text v-if="dropped > 0" class="ai-dropped">⚠️ 另有 {{ dropped }} 条军师没看懂，已丢弃</text>

          <view class="draft-list">
            <view v-for="draft in drafts" :key="draft.key" class="draft-card" :class="{ off: !draft.checked }">
              <view class="draft-check" :class="{ checked: draft.checked }" @tap="toggleChecked(draft.key)">
                <text>{{ draft.checked ? '✓' : '' }}</text>
              </view>
              <view class="draft-body">
                <input
                  class="input draft-title"
                  :value="draft.title"
                  placeholder="活的名字"
                  @input="onDraftTitle(draft.key, $event)"
                />
                <text v-if="draft.description" class="draft-desc">{{ draft.description }}</text>
                <view class="draft-meta">
                  <picker
                    mode="selector"
                    :range="priorityLabels"
                    :value="priorityIndexOf(draft.priority)"
                    @change="onDraftPriority(draft.key, $event)"
                  >
                    <view class="draft-pill">
                      <text>{{ priorityLabelOf(draft.priority) }} ▾</text>
                    </view>
                  </picker>
                  <picker mode="date" :value="draft.dueDate ?? ''" @change="onDraftDue(draft.key, $event)">
                    <view class="draft-pill">
                      <text>{{ draft.dueDate || '截止日期 ▾' }}</text>
                    </view>
                  </picker>
                  <view class="icon-btn" @tap="removeDraft(draft.key)">
                    <text>🗑</text>
                  </view>
                </view>
              </view>
            </view>
          </view>

          <view
            class="btn btn--green ai-full"
            :class="{ 'ai-disabled': submitting }"
            @tap="handleSubmitDrafts()"
          >
            <text>{{ submitting ? '军师搬运中…' : `一键上架（${submittable.length}）📦` }}</text>
          </view>
        </view>

        <view class="ai-footer">
          <text class="ai-footer-text">军师出的都是主意，拍板的永远是你 🫡</text>
        </view>
      </view>
    </scroll-view>
  </view>
</template>

<style scoped>
.ai-page {
  min-height: 100vh;
  background: var(--paper);
  background-image: radial-gradient(rgba(0, 0, 0, 0.09) 2rpx, rgba(0, 0, 0, 0) 2rpx);
  background-size: 28rpx 28rpx;
}
.ai-scroll {
  height: 100vh;
}
.ai-content {
  padding: 28rpx 24rpx 140rpx;
}
.ai-disabled {
  opacity: 0.45;
}

/* 招牌 */
.ai-hero {
  position: relative;
  padding: 8rpx 0 28rpx;
}
.ai-hero-title {
  display: block;
  font-family: var(--font-display);
  font-size: 64rpx;
  font-weight: 900;
  letter-spacing: 8rpx;
  color: var(--pink);
  text-shadow: 6rpx 6rpx 0 var(--ink);
}
.ai-hero-sub {
  display: block;
  margin-top: 16rpx;
  font-size: 24rpx;
  font-weight: 700;
  opacity: 0.78;
}
.ai-hero-sticker {
  position: absolute;
  right: 4rpx;
  top: 0;
  padding: 8rpx 18rpx;
  background: var(--ink);
  color: var(--yellow);
  border: 4rpx solid var(--ink);
  border-radius: 8rpx;
  box-shadow: 4rpx 4rpx 0 var(--pink);
  transform: rotate(-4deg);
  font-size: 20rpx;
  font-weight: 900;
  letter-spacing: 1rpx;
}

/* 钥匙引导卡 */
.ai-keyguide {
  padding: 28rpx;
  margin-bottom: 28rpx;
  background: var(--yellow);
  border: 6rpx solid var(--ink);
  border-radius: 22rpx 8rpx 22rpx 8rpx;
  box-shadow: 10rpx 10rpx 0 var(--ink);
  animation: slideUp 0.28s ease-out both;
}
.ai-keyguide.flash {
  animation: shake 0.6s ease-in-out 2;
}
.ai-keyguide-title {
  display: block;
  font-size: 34rpx;
  font-weight: 900;
  letter-spacing: 2rpx;
}
.ai-keyguide-text {
  display: block;
  margin: 12rpx 0 20rpx;
  font-size: 24rpx;
  font-weight: 700;
  line-height: 1.65;
  opacity: 0.86;
}
.ai-keyguide-row {
  display: flex;
  align-items: center;
  gap: 12rpx;
}
.ai-keyguide-input {
  flex: 1;
  min-width: 0;
}
.ai-keyguide-error {
  display: block;
  margin-top: 12rpx;
  font-size: 24rpx;
  font-weight: 900;
  color: var(--red);
}
.ai-keyguide-actions {
  display: flex;
  align-items: center;
  gap: 16rpx;
  margin-top: 20rpx;
}

/* 模型档位 */
.ai-models {
  padding: 24rpx;
}
.ai-model {
  margin-bottom: 16rpx;
}
.ai-model-label {
  display: block;
  font-size: 22rpx;
  font-weight: 900;
  opacity: 0.75;
  margin-bottom: 8rpx;
}
.ai-select {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12rpx;
  padding: 14rpx 18rpx;
  background: #fff;
  border: 4rpx solid var(--ink);
  border-radius: 12rpx 4rpx 12rpx 4rpx;
  font-size: 24rpx;
  font-weight: 900;
}
.ai-select-caret {
  font-size: 22rpx;
  opacity: 0.6;
}
.ai-model-hint {
  display: block;
  margin-top: 6rpx;
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.62;
}

/* 频道 tab */
.ai-tabs {
  display: flex;
  gap: 12rpx;
  margin: 4rpx 0 24rpx;
}
.ai-tab {
  flex: 1;
  padding: 18rpx 4rpx;
  text-align: center;
  font-size: 25rpx;
  font-weight: 900;
  letter-spacing: 1rpx;
  background: #fff;
  border: 4rpx solid var(--ink);
  border-radius: 16rpx 16rpx 6rpx 6rpx;
  box-shadow: 6rpx 6rpx 0 var(--ink);
  transition: transform 0.12s ease, box-shadow 0.12s ease;
}
.ai-tab.active {
  transform: translate(4rpx, 4rpx);
  box-shadow: 0 0 0 var(--ink);
}
.ai-tab--text.active {
  background: var(--yellow);
}
.ai-tab--image.active {
  background: var(--blue);
  color: #fff;
}
.ai-tab--rank.active {
  background: var(--green);
}

/* 面板 */
.ai-panel {
  animation: fadeIn 0.24s ease-out both;
}
.ai-panel-note {
  display: block;
  margin-bottom: 18rpx;
  font-size: 24rpx;
  font-weight: 700;
  line-height: 1.6;
  opacity: 0.78;
}
.ai-textarea {
  height: 300rpx;
  padding: 18rpx 20rpx;
  line-height: 1.7;
  border-left: 12rpx solid var(--blue);
}
.ai-text-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16rpx;
  margin-top: 16rpx;
}
.ai-count {
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.6;
}
.ai-count.over {
  color: var(--red);
  opacity: 1;
}
.ai-full {
  width: 100%;
  padding: 22rpx 0;
  font-size: 30rpx;
  text-align: center;
  margin-top: 16rpx;
}
.ai-btn-row {
  display: flex;
  gap: 16rpx;
  margin-top: 20rpx;
}
.ai-flex1 {
  flex: 1;
  padding: 20rpx 8rpx;
  font-size: 26rpx;
  text-align: center;
}

/* 语音 */
.ai-voice {
  display: flex;
  align-items: center;
  gap: 16rpx;
  margin-top: 24rpx;
  padding: 18rpx;
  background: #fff;
  border: 4rpx solid var(--ink);
  border-radius: 14rpx;
  box-shadow: 4rpx 4rpx 0 var(--ink);
}
.ai-mic {
  width: 88rpx;
  height: 88rpx;
  padding: 0;
  font-size: 36rpx;
  border-radius: 50%;
}
.ai-mic.recording {
  background: var(--red);
  color: #fff;
  animation: shake 1.2s ease-in-out infinite;
}
.ai-voice-body {
  flex: 1;
  min-width: 0;
}
.ai-voice-label {
  display: block;
  font-size: 23rpx;
  font-weight: 900;
}
.ai-voice-bar {
  height: 14rpx;
  margin-top: 10rpx;
  background: var(--paper);
  border: 3rpx solid var(--ink);
  border-radius: 10rpx;
  overflow: hidden;
}
.ai-voice-fill {
  height: 100%;
  background: var(--pink);
  transition: width 0.2s linear;
}
.ai-voice-cost {
  display: block;
  margin-top: 8rpx;
  font-size: 20rpx;
  font-weight: 700;
  opacity: 0.66;
}
.ai-voice-error {
  display: block;
  margin-top: 12rpx;
  font-size: 23rpx;
  font-weight: 900;
  color: var(--red);
}

/* 识图 */
.ai-pick {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 200rpx;
  padding: 24rpx;
  background: #fff;
  border: 4rpx dashed var(--ink);
  border-radius: 16rpx;
  text-align: center;
}
.ai-pick.busy {
  opacity: 0.6;
}
.ai-pick-text {
  font-size: 26rpx;
  font-weight: 900;
  opacity: 0.8;
}
.ai-thumb {
  width: 280rpx;
  height: 280rpx;
}
.ai-status {
  display: block;
  margin-top: 14rpx;
  padding: 12rpx 18rpx;
  font-size: 24rpx;
  font-weight: 900;
  background: var(--yellow);
  border: 3rpx solid var(--ink);
  border-radius: 10rpx;
}
.ai-readtext {
  margin-top: 20rpx;
  padding: 20rpx;
  background: var(--paper);
  border: 4rpx solid var(--ink);
  border-radius: 14rpx 6rpx 14rpx 6rpx;
}
.ai-readtext-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12rpx;
}
.ai-readtext-label {
  font-size: 23rpx;
  font-weight: 900;
  opacity: 0.78;
}
.ai-readtext-body {
  display: block;
  margin: 12rpx 0 16rpx;
  font-size: 24rpx;
  line-height: 1.7;
  word-break: break-all;
}

/* AI 生成标注 */
.ai-badge {
  padding: 4rpx 14rpx;
  font-size: 20rpx;
  font-weight: 900;
  letter-spacing: 1rpx;
  color: var(--yellow);
  background: var(--ink);
  border-radius: 20rpx;
}
.ai-caution {
  padding: 12rpx 16rpx;
  margin-bottom: 18rpx;
  border: 4rpx solid var(--ink);
  border-radius: 10rpx;
  background-image: repeating-linear-gradient(
    45deg,
    var(--yellow) 0 18rpx,
    var(--ink) 18rpx 30rpx
  );
}
.ai-caution-text {
  display: inline-block;
  padding: 4rpx 14rpx;
  font-size: 22rpx;
  font-weight: 900;
  letter-spacing: 1rpx;
  color: var(--yellow);
  background: var(--ink);
  border-radius: 6rpx;
}

/* 排班 */
.ai-rank-active {
  display: block;
  margin-top: 16rpx;
  font-size: 24rpx;
  font-weight: 900;
  color: var(--blue);
}
.ai-rank-note {
  display: block;
  margin-top: 12rpx;
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.72;
}
.rank-list {
  margin-top: 8rpx;
}
.rank-card {
  display: flex;
  align-items: flex-start;
  gap: 16rpx;
  padding: 18rpx;
  margin-bottom: 16rpx;
  background: #fff;
  border: 4rpx solid var(--ink);
  border-radius: 14rpx 6rpx 14rpx 6rpx;
  box-shadow: 5rpx 5rpx 0 var(--ink);
  animation: fadeIn 0.28s ease-out both;
}
.rank-no {
  flex-shrink: 0;
  width: 52rpx;
  height: 52rpx;
  line-height: 46rpx;
  text-align: center;
  font-size: 26rpx;
  font-weight: 900;
  color: var(--ink);
  background: var(--green);
  border: 3rpx solid var(--ink);
  border-radius: 50%;
}
.rank-body {
  flex: 1;
  min-width: 0;
}
.rank-title {
  display: block;
  font-size: 27rpx;
  font-weight: 900;
}
.rank-reason {
  display: block;
  margin-top: 6rpx;
  font-size: 22rpx;
  font-weight: 700;
  line-height: 1.6;
  opacity: 0.72;
}
.rank-preview {
  margin-top: 24rpx;
  padding: 18rpx;
  background: var(--paper);
  border: 4rpx dashed var(--ink);
  border-radius: 14rpx;
}
.rank-preview-title {
  display: block;
  font-size: 23rpx;
  font-weight: 900;
  margin-bottom: 10rpx;
  opacity: 0.8;
}
.rank-preview-row {
  display: flex;
  align-items: center;
  gap: 12rpx;
  padding: 6rpx 0;
}
.rank-preview-no {
  font-size: 22rpx;
  font-weight: 900;
  opacity: 0.55;
}
.rank-preview-name {
  flex: 1;
  font-size: 24rpx;
  font-weight: 700;
}

/* 草稿 */
.ai-drafts {
  animation: slideUp 0.26s ease-out both;
}
.ai-draft-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12rpx;
}
.ai-reply {
  display: block;
  margin: 14rpx 0;
  padding: 16rpx 18rpx;
  font-size: 25rpx;
  font-weight: 700;
  line-height: 1.65;
  background: var(--paper);
  border-left: 10rpx solid var(--pink);
  border-radius: 8rpx;
}
.ai-dropped {
  display: block;
  margin-bottom: 14rpx;
  font-size: 22rpx;
  font-weight: 900;
  color: var(--red);
}
.draft-card {
  display: flex;
  align-items: flex-start;
  gap: 14rpx;
  padding: 18rpx;
  margin-bottom: 16rpx;
  background: #fff;
  border: 4rpx solid var(--ink);
  border-radius: 14rpx 6rpx 14rpx 6rpx;
  box-shadow: 5rpx 5rpx 0 var(--ink);
}
.draft-card.off {
  opacity: 0.5;
  box-shadow: 2rpx 2rpx 0 var(--ink);
}
.draft-check {
  flex-shrink: 0;
  width: 52rpx;
  height: 52rpx;
  line-height: 46rpx;
  text-align: center;
  font-size: 30rpx;
  font-weight: 900;
  background: #fff;
  border: 4rpx solid var(--ink);
  border-radius: 12rpx;
}
.draft-check.checked {
  background: var(--green);
}
.draft-body {
  flex: 1;
  min-width: 0;
}
.draft-title {
  font-size: 26rpx;
  padding: 12rpx 16rpx;
}
.draft-desc {
  display: block;
  margin-top: 10rpx;
  font-size: 22rpx;
  font-weight: 700;
  line-height: 1.6;
  opacity: 0.72;
}
.draft-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12rpx;
  margin-top: 14rpx;
}
.draft-pill {
  padding: 10rpx 18rpx;
  font-size: 22rpx;
  font-weight: 900;
  background: var(--paper);
  border: 3rpx solid var(--ink);
  border-radius: 30rpx;
}

/* 登录闸门 */
.ai-gate {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16rpx;
  margin: 120rpx 32rpx;
  padding: 56rpx 40rpx;
  text-align: center;
}
.ai-gate-emoji {
  font-size: 88rpx;
}
.ai-gate-title {
  font-size: 34rpx;
  font-weight: 900;
}
.ai-gate-sub {
  font-size: 24rpx;
  font-weight: 700;
  opacity: 0.7;
}
.ai-gate-btn {
  margin-top: 12rpx;
  padding: 20rpx 44rpx;
}

.ai-footer {
  padding: 40rpx 0 20rpx;
  text-align: center;
}
.ai-footer-text {
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.6;
}
</style>
