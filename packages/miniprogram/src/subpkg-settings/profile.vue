<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { isUnauthorizedError } from '@todo/api-core';

import MemeToast from '@/components/MemeToast.vue';
import PrivacyDialog from '@/components/PrivacyDialog.vue';
import { useAuth } from '@/composables/useAuth';
import { useProfile } from '@/composables/useProfile';
import { downloadAuthedImage } from '@/utils/authedImage';

/* ---------------- 契约（逐字对齐 backend/src/routes/profile.ts） ---------------- */

const NAME_MAX = 30;
const MOTTO_MAX = 100;
/** avatar dataUrl 总长上限；后端只认 jpeg/png 两种前缀 */
const AVATAR_MAX_LENGTH = 200_000;
/** 压缩阶梯：先降质量再缩边长（微信端 quality 对 png 无效，只能靠缩边长兜底） */
const AVATAR_LADDER: Array<{ quality: number; width?: number }> = [
  { quality: 70 },
  { quality: 60, width: 640 },
  { quality: 45, width: 480 },
  { quality: 30, width: 320 },
];

/* ---------------- 全局态 ---------------- */

const { user, checkSession, markLoggedOut } = useAuth();
const { profile, avatarUrl, fetchProfile, updateProfile } = useProfile();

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
  say(err instanceof Error && err.message ? err.message : '档案没改成，稍后再试 🫠');
}

/* ---------------- 表单 ---------------- */

const nameInput = ref('');
const mottoInput = ref('');
const nameError = ref('');
const mottoError = ref('');
const saving = ref(false);

const nameCount = computed(() => nameInput.value.length);
const mottoCount = computed(() => mottoInput.value.length);

/** 与云端档案不一致才亮「保存」，避免无意义的 PATCH */
const dirty = computed(
  () =>
    nameInput.value !== (profile.value?.displayName ?? '') ||
    mottoInput.value !== (profile.value?.motto ?? ''),
);

/** 把云端档案灌进表单；用户正在改（dirty）时不覆盖，除非 force */
function syncForm(force = false): void {
  if (!force && dirty.value) return;
  nameInput.value = profile.value?.displayName ?? '';
  mottoInput.value = profile.value?.motto ?? '';
  nameError.value = '';
  mottoError.value = '';
}

function validate(): boolean {
  nameError.value = '';
  mottoError.value = '';
  let ok = true;
  if (nameInput.value.trim().length > NAME_MAX) {
    nameError.value = `昵称太长，压到 ${NAME_MAX} 字以内 📏`;
    ok = false;
  }
  if (mottoInput.value.trim().length > MOTTO_MAX) {
    mottoError.value = `座右铭太长，压到 ${MOTTO_MAX} 字以内 📏`;
    ok = false;
  }
  return ok;
}

/** 小程序端不用 v-model：:value + @input 更可控（与项目其他页面一致） */
function onNameInput(e: any): void {
  nameInput.value = String(e.detail.value ?? '');
  nameError.value = '';
}

function onMottoInput(e: any): void {
  mottoInput.value = String(e.detail.value ?? '');
  mottoError.value = '';
}

/** 空串一律传 null 走 PATCH 的清除语义，免得库里存进空字符串 */
async function handleSave(): Promise<void> {
  if (saving.value || !validate()) return;
  saving.value = true;
  try {
    const name = nameInput.value.trim();
    const motto = mottoInput.value.trim();
    await updateProfile({ displayName: name || null, motto: motto || null });
    syncForm(true);
    uni.vibrateShort({ type: 'light', fail: () => {} });
    say('档案已更新，工牌换新 🪪');
  } catch (err) {
    fail(err);
  } finally {
    saving.value = false;
  }
}

function handleReset(): void {
  syncForm(true);
  say('已还原成云端档案 ↩️');
}

/* ---------------- 头像 ---------------- */

const avatarSrc = ref('');
const avatarBusy = ref(false);
const avatarStatus = ref('');

async function loadAvatar(): Promise<void> {
  const url = avatarUrl.value;
  if (!url) {
    avatarSrc.value = '';
    return;
  }
  try {
    avatarSrc.value = await downloadAuthedImage(url);
  } catch {
    // 204（还没头像）/ 401 / 网络失败统一退回占位，不打扰用户
    avatarSrc.value = '';
  }
}

// updateProfile({avatar}) 成功后 composable 内部 avatarVersion +1 → 地址变 → 重新下载预览
watch(avatarUrl, () => {
  void loadAvatar();
});

function pickAvatar(): Promise<string | null> {
  return new Promise((resolve, reject) => {
    uni.chooseImage({
      count: 1,
      sizeType: ['compressed'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        const paths = Array.isArray(res.tempFilePaths) ? res.tempFilePaths : [res.tempFilePaths];
        resolve(paths[0] ?? null);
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

function shrinkImage(src: string, quality: number, width?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    uni.compressImage({
      src,
      quality,
      compressedWidth: width,
      success: (res: any) => resolve(String(res.tempFilePath ?? src)),
      fail: (err: any) => reject(new Error(err?.errMsg ?? '图片压缩失败')),
    });
  });
}

/** 读成 base64（后端要 dataUrl，不是 multipart） */
function readAsBase64(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    uni.getFileSystemManager().readFile({
      filePath,
      encoding: 'base64',
      success: (res) => {
        const data = res.data;
        if (typeof data === 'string' && data !== '') {
          resolve(data);
          return;
        }
        reject(new Error('头像没读成 base64'));
      },
      fail: (err) => {
        const msg = (err as { errMsg?: string })?.errMsg ?? '头像读取失败';
        reject(new Error(msg));
      },
    });
  });
}

function toDataUrl(filePath: string, base64: string): string {
  const mime = /\.png($|\?)/i.test(filePath) ? 'image/png' : 'image/jpeg';
  return `data:${mime};base64,${base64}`;
}

/** 沿压缩阶梯往下试，直到 dataUrl 落进后端 200000 字符限额 */
async function buildAvatarDataUrl(src: string): Promise<string> {
  let last = '';
  for (const step of AVATAR_LADDER) {
    const path = await shrinkImage(src, step.quality, step.width).catch(() => src);
    const base64 = await readAsBase64(path);
    last = toDataUrl(path, base64);
    if (last.length <= AVATAR_MAX_LENGTH) return last;
  }
  throw new Error(`图太大了，压到最小仍超 ${AVATAR_MAX_LENGTH} 字符，换张小一点的 📏`);
}

async function handlePickAvatar(): Promise<void> {
  if (avatarBusy.value) return;
  try {
    const src = await pickAvatar();
    if (!src) return;
    avatarBusy.value = true;
    avatarStatus.value = '压图中，头像要瘦身…';
    const dataUrl = await buildAvatarDataUrl(src);
    avatarStatus.value = '上传档案室…';
    await updateProfile({ avatar: dataUrl });
    avatarStatus.value = '';
    uni.vibrateShort({ type: 'medium', fail: () => {} });
    say('头像已换上，精神多了 📸');
  } catch (err) {
    avatarStatus.value = '';
    fail(err);
  } finally {
    avatarBusy.value = false;
  }
}

function handleRemoveAvatar(): void {
  if (avatarBusy.value || !profile.value?.hasAvatar) return;
  uni.showModal({
    title: '摘掉头像？',
    content: '档案室的头像会被清空，改回首字母占位图。',
    confirmText: '摘掉',
    cancelText: '留着',
    success: (res) => {
      if (res.confirm) void runRemoveAvatar();
    },
  });
}

async function runRemoveAvatar(): Promise<void> {
  avatarBusy.value = true;
  try {
    await updateProfile({ avatar: null });
    avatarSrc.value = '';
    uni.vibrateShort({ type: 'light', fail: () => {} });
    say('头像已摘下 🎭');
  } catch (err) {
    fail(err);
  } finally {
    avatarBusy.value = false;
  }
}

/* ---------------- 展示字段 ---------------- */

const displayName = computed(() => profile.value?.displayName?.trim() || user.value?.username || '无名牛马');
const initial = computed(() => displayName.value.slice(0, 1).toUpperCase());
const hasAvatar = computed(() => profile.value?.hasAvatar === true);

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
  syncForm();
  await loadAvatar();
}

onShow(() => {
  void bootstrap();
});
</script>

<template>
  <view class="profile">
    <view class="profile-bg"></view>

    <MemeToast v-if="toastKey > 0" :key="toastKey" :message="toastMessage" @close="toastKey = 0" />
    <!--
      不传 scene：不主动弹。但本页的 uni.chooseImage 是隐私接口，
      没授权时微信会回调 onNeedPrivacyAuthorization，弹窗就地出现，
      同意后选图会自动接着跑——所以这份挂载不是多余的。
    -->
    <PrivacyDialog />

    <scroll-view scroll-y class="profile-scroll">
      <view class="profile-inner">
        <!-- 未登录闸门 -->
        <view v-if="!user" class="card gate">
          <text class="section-title">先登录再改档案 🔒</text>
          <text class="gate-text">人事档案只对在岗牛马开放。</text>
          <view class="btn btn--yellow gate-btn" @tap="goLogin">
            <text>回「我的」登录</text>
          </view>
        </view>

        <template v-else>
          <!-- 档案抬头 -->
          <view class="sheet">
            <view class="sheet-head">
              <text class="sheet-title">人事档案 · 个人条目</text>
              <text class="sheet-stamp">CONFIDENTIAL</text>
            </view>

            <!-- 照片位 -->
            <view class="photo-row">
              <view class="photo-frame">
                <image v-if="avatarSrc" class="photo" :src="avatarSrc" mode="aspectFill" />
                <view v-else class="photo photo--empty">
                  <text class="photo-initial">{{ initial }}</text>
                </view>
                <view class="photo-tape"></view>
              </view>
              <view class="photo-actions">
                <view class="btn btn--mini btn--blue" :class="{ 'btn--busy': avatarBusy }" @tap="handlePickAvatar">
                  <text>{{ avatarBusy ? '处理中…' : '换张照片' }}</text>
                </view>
                <view
                  v-if="hasAvatar"
                  class="btn btn--mini"
                  :class="{ 'btn--busy': avatarBusy }"
                  @tap="handleRemoveAvatar"
                >
                  <text>摘掉头像</text>
                </view>
                <text v-if="avatarStatus" class="photo-status">{{ avatarStatus }}</text>
                <text class="muted photo-hint">自动压到 200KB 字符以内，只留 jpeg/png</text>
              </view>
            </view>

            <view class="dashed-sep"></view>

            <!-- 昵称 -->
            <view class="field">
              <text class="field-label">称呼（显示在工牌上）</text>
              <input
                class="input"
                type="text"
                :value="nameInput"
                :maxlength="NAME_MAX"
                placeholder="想让人怎么叫你"
                placeholder-style="color:rgba(0,0,0,0.32);font-weight:700;"
                @input="onNameInput"
              />
              <view class="field-foot">
                <text v-if="nameError" class="field-error">{{ nameError }}</text>
                <text class="counter">{{ nameCount }}/{{ NAME_MAX }}</text>
              </view>
            </view>

            <!-- 座右铭 -->
            <view class="field">
              <text class="field-label">座右铭（军师写关怀留言时会引用）</text>
              <textarea
                class="input sheet-textarea"
                :value="mottoInput"
                :maxlength="MOTTO_MAX"
                placeholder="例：先干完再摸鱼"
                placeholder-style="color:rgba(0,0,0,0.32);font-weight:700;"
                @input="onMottoInput"
              />
              <view class="field-foot">
                <text v-if="mottoError" class="field-error">{{ mottoError }}</text>
                <text class="counter">{{ mottoCount }}/{{ MOTTO_MAX }}</text>
              </view>
            </view>

            <view class="sheet-actions">
              <view
                class="btn btn--yellow sheet-btn"
                :class="{ 'btn--busy': saving || !dirty }"
                @tap="handleSave"
              >
                <text>{{ saving ? '盖章中…' : dirty ? '保存档案' : '没有改动' }}</text>
              </view>
              <view class="btn btn--mini sheet-btn" @tap="handleReset">
                <text>还原</text>
              </view>
            </view>
          </view>

          <view class="card note">
            <text class="section-title">说明</text>
            <text class="note-line">· 账号名（@{{ user.username }}）由注册时确定，不可修改。</text>
            <text class="note-line">· 头像以 base64 dataUrl 存进档案，不走对象存储。</text>
            <text class="note-line">· 清空输入框再保存，等于把该字段从档案里抹掉。</text>
          </view>
        </template>
      </view>
    </scroll-view>
  </view>
</template>

<style scoped>
.profile {
  position: relative;
  height: 100vh;
  background: var(--paper);
}

/* 档案纸底纹：横向格线 */
.profile-bg {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  background-image: repeating-linear-gradient(
    to bottom,
    transparent 0,
    transparent 56rpx,
    rgba(41, 121, 255, 0.1) 56rpx,
    rgba(41, 121, 255, 0.1) 58rpx
  );
}

.profile-scroll {
  position: relative;
  height: 100vh;
}

.profile-inner {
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

/* ---------------- 档案表 ---------------- */
.sheet {
  position: relative;
  padding: 26rpx 24rpx 28rpx;
  background: #fff;
  border: 5rpx solid var(--ink);
  border-radius: 8rpx;
  box-shadow: 10rpx 10rpx 0 var(--ink);
  margin-bottom: 32rpx;
}

.sheet-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14rpx;
  padding-bottom: 16rpx;
  border-bottom: 5rpx solid var(--ink);
}
.sheet-title {
  font-family: var(--font-display);
  font-size: 34rpx;
  font-weight: 900;
  letter-spacing: 2rpx;
}
.sheet-stamp {
  flex-shrink: 0;
  padding: 4rpx 12rpx;
  font-size: 18rpx;
  font-weight: 900;
  letter-spacing: 2rpx;
  color: var(--red);
  border: 3rpx solid var(--red);
  border-radius: 6rpx;
  transform: rotate(-4deg);
  opacity: 0.85;
}

/* 照片位 */
.photo-row {
  display: flex;
  align-items: flex-start;
  gap: 24rpx;
  padding: 26rpx 0 6rpx;
}
.photo-frame {
  position: relative;
  flex-shrink: 0;
  width: 168rpx;
  height: 200rpx;
}
.photo {
  width: 168rpx;
  height: 200rpx;
  background: var(--paper);
  border: 4rpx solid var(--ink);
  border-radius: 6rpx;
  box-shadow: 5rpx 5rpx 0 var(--ink);
}
.photo--empty {
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--blue);
}
.photo-initial {
  font-family: var(--font-display);
  font-size: 72rpx;
  font-weight: 900;
  color: #fff;
}
/* 胶带：把照片贴在档案上 */
.photo-tape {
  position: absolute;
  top: -16rpx;
  left: 50%;
  width: 96rpx;
  height: 28rpx;
  margin-left: -48rpx;
  background: rgba(255, 215, 0, 0.85);
  border: 2rpx solid rgba(0, 0, 0, 0.25);
  transform: rotate(-6deg);
}

.photo-actions {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 12rpx;
}
.photo-status {
  font-size: 22rpx;
  font-weight: 900;
  color: var(--blue);
}
.photo-hint {
  font-size: 20rpx;
  line-height: 1.5;
}

/* 表单 */
.field {
  margin-bottom: 24rpx;
}
.field-label {
  display: block;
  font-size: 24rpx;
  font-weight: 900;
  margin-bottom: 10rpx;
  opacity: 0.8;
}
.sheet-textarea {
  height: 140rpx;
  padding-top: 16rpx;
  line-height: 1.6;
}
.counter {
  margin-left: auto;
  font-size: 20rpx;
  font-weight: 900;
  opacity: 0.45;
}

.field-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12rpx;
  margin-top: 8rpx;
}

.sheet-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 16rpx;
  margin-top: 8rpx;
}
.sheet-btn {
  flex: 1;
  min-width: 200rpx;
}

.btn--busy {
  opacity: 0.55;
}

/* 说明 */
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
