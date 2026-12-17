<script setup lang="ts">
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { aiApi, ApiError, isUnauthorizedError } from '@todo/api-core';

import MemeToast from '@/components/MemeToast.vue';
import PrivacyDialog from '@/components/PrivacyDialog.vue';
import { useAuth } from '@/composables/useAuth';
import { useProfile } from '@/composables/useProfile';
import { formatCny, resolvePrice } from '@/utils/tokenBudget';

/* ---------------- 契约（逐字对齐 backend/src/routes/profile.ts PUT /api-key） ---------------- */

const KEY_MAX = 128;
const KEY_PREFIX = 'sk-';

/* ---------------- 全局态 ---------------- */

const { user, checkSession, markLoggedOut } = useAuth();
const { profile, fetchProfile, setApiKey, removeApiKey } = useProfile();

const toastMessage = ref('');
const toastKey = ref(0);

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

function fail(err: unknown): void {
  if (isUnauthorizedError(err)) {
    sessionExpired();
    return;
  }
  say(err instanceof Error && err.message ? err.message : '钥匙没交接成，稍后再试 🫠');
}

/* ---------------- 当前钥匙状态 ---------------- */

const configured = computed(() => profile.value?.aiKey.configured === true);
/** 后端只回掩码，明文永不出库 */
const masked = computed(() => profile.value?.aiKey.masked ?? '');

/* ---------------- 配钥匙 ---------------- */

const keyInput = ref('');
const keyVisible = ref(false);
const keyError = ref('');
const saving = ref(false);
const removing = ref(false);

function onKeyInput(e: any): void {
  keyInput.value = String(e.detail.value ?? '');
  keyError.value = '';
}

function toggleVisible(): void {
  keyVisible.value = !keyVisible.value;
}

/** 前端先拦一道格式，省一次注定 400 的往返 */
function precheck(): boolean {
  const key = keyInput.value.trim();
  if (!key) {
    keyError.value = '先贴上密钥，军师才能开工 🔑';
    return false;
  }
  if (!key.startsWith(KEY_PREFIX)) {
    keyError.value = `百炼密钥是 ${KEY_PREFIX} 开头的，核对一下 🔍`;
    return false;
  }
  if (key.length > KEY_MAX) {
    keyError.value = `密钥太长，${KEY_MAX} 字符以内 📏`;
    return false;
  }
  return true;
}

/** 保存：后端会拿钥匙真敲一次百炼的门（列模型接口），通过才 201 落库 */
async function handleSave(): Promise<void> {
  if (saving.value || !precheck()) return;
  saving.value = true;
  keyError.value = '';
  try {
    const info = await setApiKey(keyInput.value.trim());
    keyInput.value = '';
    keyVisible.value = false;
    uni.vibrateShort({ type: 'medium', fail: () => {} });
    say(`钥匙已上岗（${info.masked ?? '已配置'}），军师开工 🔑`);
  } catch (err) {
    if (isUnauthorizedError(err)) {
      sessionExpired();
      return;
    }
    // 后端三档语义：400 格式错/密钥无效、502 连不上百炼、503 服务端缺加密主密钥
    if (err instanceof ApiError && err.status === 400) {
      keyError.value = err.message || '密钥无效，去百炼控制台核对 🔍';
    } else if (err instanceof ApiError && err.status === 502) {
      keyError.value = '连不上百炼，稍后再试 🌪️';
    } else if (err instanceof ApiError && err.status === 503) {
      keyError.value = '服务端没配加密主密钥，钥匙没处放，找运维 🔧';
    } else {
      keyError.value = err instanceof Error && err.message ? err.message : '钥匙交接翻车了 🫠';
    }
  } finally {
    saving.value = false;
  }
}

function handleRemove(): void {
  if (removing.value || !configured.value) return;
  uni.showModal({
    title: '拔掉钥匙？',
    content: '拔掉后 AI 拆解、识图、排班、知识库检索、军师对话全部歇菜（402），要重新配一把才能用。',
    confirmText: '拔掉',
    cancelText: '留着',
    success: (res) => {
      if (res.confirm) void runRemove();
    },
  });
}

async function runRemove(): Promise<void> {
  removing.value = true;
  try {
    await removeApiKey();
    keyInput.value = '';
    uni.vibrateShort({ type: 'light', fail: () => {} });
    say('钥匙已拔掉，军师休假去了 🏖️');
  } catch (err) {
    fail(err);
  } finally {
    removing.value = false;
  }
}

/* ---------------- 牌价表（纯前端换算，不触网） ---------------- */

interface PriceRow {
  kind: 'text' | 'vision';
  model: string;
  inputText: string;
  outputText: string;
  isDefault: boolean;
}

const priceRows = ref<PriceRow[]>([]);
const pricesLoading = ref(false);

function priceText(perK: number): string {
  return perK > 0 ? `${formatCny(perK)} / 1k` : '—';
}

async function loadCatalog(): Promise<void> {
  pricesLoading.value = true;
  try {
    const catalog = await aiApi.models();
    const rows: PriceRow[] = [];
    const push = (kind: 'text' | 'vision', options: string[], dflt: string): void => {
      for (const m of options) {
        const { price } = resolvePrice(m);
        rows.push({
          kind,
          model: m,
          inputText: priceText(price.inputPerK),
          outputText: priceText(price.outputPerK),
          isDefault: m === dflt,
        });
      }
    };
    push('text', catalog.text.options, catalog.text.default);
    push('vision', catalog.vision.options, catalog.vision.default);
    priceRows.value = rows;
  } catch (err) {
    // 牌价表拉不到不阻断配钥匙这件正事
    if (isUnauthorizedError(err)) sessionExpired();
  } finally {
    pricesLoading.value = false;
  }
}

const textRows = computed(() => priceRows.value.filter((r) => r.kind === 'text'));
const visionRows = computed(() => priceRows.value.filter((r) => r.kind === 'vision'));

/* ---------------- 生命周期 ---------------- */

async function bootstrap(): Promise<void> {
  if (!user.value) await checkSession();
  if (!user.value) return;
  try {
    await fetchProfile();
  } catch (err) {
    fail(err);
    return;
  }
  await loadCatalog();
}

onShow(() => {
  void bootstrap();
});
</script>

<template>
  <view class="vault">
    <view class="vault-bg"></view>

    <MemeToast v-if="toastKey > 0" :key="toastKey" :message="toastMessage" @close="toastKey = 0" />
    <!-- 不传 scene：不主动弹，只当隐私弹窗的渲染出口（详见 PrivacyDialog 注释） -->
    <PrivacyDialog />

    <scroll-view scroll-y class="vault-scroll">
      <view class="vault-inner">
        <!-- 未登录闸门 -->
        <view v-if="!user" class="card gate">
          <text class="section-title">先登录再碰钥匙 🔒</text>
          <text class="gate-text">密钥柜只对在岗牛马开放。</text>
          <view class="btn btn--yellow gate-btn" @tap="goLogin">
            <text>回「我的」登录</text>
          </view>
        </view>

        <template v-else>
          <!-- 柜门：当前状态 -->
          <view class="door" :class="{ 'door--open': configured }">
            <view class="dial">
              <text class="dial-icon">{{ configured ? '🔐' : '🔓' }}</text>
            </view>
            <view class="door-info">
              <text class="door-title">{{ configured ? '钥匙在岗' : '柜子空着' }}</text>
              <text v-if="configured" class="door-mask">{{ masked }}</text>
              <text v-else class="door-warn">军师没钥匙，所有 AI 功能都会 402 罢工</text>
            </view>
          </view>

          <!-- 警戒条：未配置时说明影响面 -->
          <view v-if="!configured" class="caution">
            <text class="caution-text">拆解 · 识图 · 排班 · 知识库检索 · 军师对话，全都靠这把钥匙</text>
          </view>

          <!-- 配钥匙 -->
          <view class="card form-card">
            <text class="section-title">{{ configured ? '换一把钥匙' : '配一把钥匙' }}</text>
            <text class="form-hint">
              去阿里云百炼控制台申请 API-KEY，形如 sk-xxxxxxxx。后端会拿它真敲一次百炼的门，敲得通才落库。
            </text>

            <view class="key-row">
              <input
                class="input key-input"
                type="text"
                :password="!keyVisible"
                :value="keyInput"
                :maxlength="KEY_MAX"
                placeholder="sk- 开头的百炼密钥"
                placeholder-style="color:rgba(0,0,0,0.32);font-weight:700;"
                :disabled="saving"
                @input="onKeyInput"
              />
              <view class="icon-btn" @tap="toggleVisible">
                <text>{{ keyVisible ? '🙈' : '👁️' }}</text>
              </view>
            </view>

            <text v-if="keyError" class="field-error key-error">{{ keyError }}</text>

            <view class="form-actions">
              <view class="btn btn--green form-btn" :class="{ 'btn--busy': saving }" @tap="handleSave">
                <text>{{ saving ? '敲门验证中…' : configured ? '换钥匙' : '交给后端保管' }}</text>
              </view>
              <view
                v-if="configured"
                class="btn btn--mini btn--pink form-btn"
                :class="{ 'btn--busy': removing }"
                @tap="handleRemove"
              >
                <text>{{ removing ? '拔钥匙中…' : '拔掉钥匙' }}</text>
              </view>
            </view>

            <view class="dashed-sep"></view>
            <text class="muted">
              密钥在服务端用主密钥加密后落库，接口只回掩码；小程序本地不存明文，换设备也不会带走。
            </text>
          </view>

          <!-- 牌价表 -->
          <view class="card price-card">
            <view class="price-head">
              <text class="section-title">牌价参考</text>
              <text class="muted">前端静态换算，实际以百炼账单为准</text>
            </view>

            <text v-if="pricesLoading" class="price-loading">正在抄牌价… 💴</text>

            <template v-else-if="textRows.length > 0 || visionRows.length > 0">
              <view v-if="textRows.length > 0" class="price-group">
                <text class="price-group-title">文本档</text>
                <view v-for="row in textRows" :key="`t-${row.model}`" class="price-row">
                  <view class="price-model">
                    <text class="price-model-text" user-select>{{ row.model }}</text>
                    <text v-if="row.isDefault" class="price-default">默认</text>
                  </view>
                  <text class="price-cell">入 {{ row.inputText }}</text>
                  <text class="price-cell">出 {{ row.outputText }}</text>
                </view>
              </view>

              <view v-if="visionRows.length > 0" class="price-group">
                <text class="price-group-title">识图档</text>
                <view v-for="row in visionRows" :key="`v-${row.model}`" class="price-row">
                  <view class="price-model">
                    <text class="price-model-text" user-select>{{ row.model }}</text>
                    <text v-if="row.isDefault" class="price-default">默认</text>
                  </view>
                  <text class="price-cell">入 {{ row.inputText }}</text>
                  <text class="price-cell">出 {{ row.outputText }}</text>
                </view>
              </view>
            </template>

            <text v-else class="price-loading">牌价没抄到，不影响配钥匙 🤷</text>
          </view>

          <!-- 说明 -->
          <view class="card note">
            <text class="section-title">常见问题</text>
            <text class="note-line">· 400 密钥无效：多半是复制时带了空格，或钥匙已被删除。</text>
            <text class="note-line">· 502 连不上百炼：上游抽风或服务端网络受限，过会儿再试。</text>
            <text class="note-line">· 503 没处放：服务端缺 AI_KEY_SECRET 主密钥，得找运维补。</text>
            <text class="note-line">· 余额不足会在调用时报 AI_KEY_INVALID，回来换一把即可。</text>
          </view>
        </template>
      </view>
    </scroll-view>
  </view>
</template>

<style scoped>
.vault {
  position: relative;
  height: 100vh;
  background: var(--paper);
}

/* 金属网格底纹：保险柜房 */
.vault-bg {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  background-image: linear-gradient(rgba(0, 0, 0, 0.06) 2rpx, transparent 2rpx),
    linear-gradient(90deg, rgba(0, 0, 0, 0.06) 2rpx, transparent 2rpx);
  background-size: 48rpx 48rpx, 48rpx 48rpx;
}

.vault-scroll {
  position: relative;
  height: 100vh;
}

.vault-inner {
  padding: 32rpx 28rpx 64rpx;
}

/* 闸门 */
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

/* ---------------- 柜门 ---------------- */
.door {
  display: flex;
  align-items: center;
  gap: 22rpx;
  padding: 26rpx 24rpx;
  margin-bottom: 24rpx;
  background: #e6e6e6;
  border: 5rpx solid var(--ink);
  border-radius: 20rpx 8rpx 20rpx 8rpx;
  box-shadow: 10rpx 10rpx 0 var(--ink);
}
.door--open {
  background: var(--green);
}
.dial {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 108rpx;
  height: 108rpx;
  background: #fff;
  border: 5rpx solid var(--ink);
  border-radius: 50%;
  box-shadow: inset 0 0 0 6rpx rgba(0, 0, 0, 0.12);
}
.dial-icon {
  font-size: 48rpx;
}
.door-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6rpx;
}
.door-title {
  font-family: var(--font-display);
  font-size: 36rpx;
  font-weight: 900;
  letter-spacing: 2rpx;
}
.door-mask {
  font-size: 26rpx;
  font-weight: 900;
  letter-spacing: 2rpx;
  color: var(--ink);
}
.door-warn {
  font-size: 24rpx;
  font-weight: 900;
  color: var(--red);
}

/* 警戒条：黄黑斜纹 */
.caution {
  padding: 14rpx 18rpx;
  margin-bottom: 24rpx;
  background-image: repeating-linear-gradient(
    -45deg,
    var(--yellow) 0,
    var(--yellow) 18rpx,
    var(--ink) 18rpx,
    var(--ink) 36rpx
  );
  border: 4rpx solid var(--ink);
  border-radius: 10rpx;
  box-shadow: 5rpx 5rpx 0 var(--ink);
}
.caution-text {
  display: block;
  padding: 6rpx 12rpx;
  background: rgba(255, 255, 255, 0.92);
  font-size: 22rpx;
  font-weight: 900;
  text-align: center;
}

/* ---------------- 表单 ---------------- */
.form-card {
  background: var(--card-bg);
}
.form-hint {
  display: block;
  font-size: 24rpx;
  font-weight: 700;
  line-height: 1.7;
  opacity: 0.75;
  margin-bottom: 20rpx;
}
.key-row {
  display: flex;
  align-items: center;
  gap: 14rpx;
}
.key-input {
  flex: 1;
  min-width: 0;
}
.key-error {
  display: block;
  margin-top: 12rpx;
}
.form-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 16rpx;
  margin-top: 22rpx;
}
.form-btn {
  flex: 1;
  min-width: 200rpx;
}

.btn--busy {
  opacity: 0.55;
}

/* ---------------- 牌价表 ---------------- */
.price-card {
  background: #fff;
}
.price-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12rpx;
  margin-bottom: 8rpx;
}
.price-head .section-title {
  margin: 0;
}
.price-loading {
  display: block;
  padding: 20rpx 0;
  font-size: 24rpx;
  font-weight: 900;
  opacity: 0.6;
  text-align: center;
}
.price-group {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  margin-top: 16rpx;
}
.price-group-title {
  font-size: 22rpx;
  font-weight: 900;
  letter-spacing: 2rpx;
  padding: 4rpx 12rpx;
  margin-bottom: 10rpx;
  background: var(--ink);
  color: var(--yellow);
  border-radius: 6rpx;
}
.price-row {
  display: flex;
  align-items: center;
  gap: 12rpx;
  width: 100%;
  box-sizing: border-box;
  padding: 12rpx 4rpx;
  border-bottom: 3rpx dashed rgba(0, 0, 0, 0.16);
}
.price-row:last-child {
  border-bottom: none;
}
.price-model {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8rpx;
}
.price-model-text {
  font-size: 24rpx;
  font-weight: 900;
}
.price-default {
  flex-shrink: 0;
  padding: 2rpx 8rpx;
  font-size: 18rpx;
  font-weight: 900;
  background: var(--pink);
  color: #fff;
  border: 2rpx solid var(--ink);
  border-radius: 4rpx;
}
.price-cell {
  flex-shrink: 0;
  width: 150rpx;
  font-size: 20rpx;
  font-weight: 700;
  text-align: right;
  opacity: 0.75;
}

/* ---------------- 说明 ---------------- */
.note {
  background: var(--card-bg);
}
.note-line {
  display: block;
  font-size: 24rpx;
  font-weight: 700;
  line-height: 1.9;
  opacity: 0.75;
}
</style>
