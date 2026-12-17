<script setup lang="ts">
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { isUnauthorizedError } from '@todo/api-core';
import type { ChatSession } from '@todo/api-core';

import MemeToast from '@/components/MemeToast.vue';
import PrivacyDialog from '@/components/PrivacyDialog.vue';
import { useAuth } from '@/composables/useAuth';
import { useChat } from '@/composables/useChat';
import { isUnread } from '@/utils/chatRead';

/* ---------------- 全局态 ---------------- */

const { user, checkSession, markLoggedOut } = useAuth();
const { sessions, loadingSessions, error, fetchSessions, removeSession, newSession } = useChat();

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
  say(err instanceof Error && err.message ? err.message : '值班簿翻不开，稍后再试 🫠');
}

/* ---------------- 展示派生 ---------------- */

/** storage 不是响应式源：从会话页返回时 +1，强制重算未读点 */
const readVersion = ref(0);

function titleOf(session: ChatSession): string {
  const title = session.title?.trim();
  if (title) return title;
  const summary = session.summary?.trim();
  return summary ? summary.slice(0, 20) : '新会话';
}

/** 今天只显示时分，今年显示月日，更早带年份 */
function formatTime(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return `今天 ${hh}:${mm}`;
  if (d.getFullYear() === now.getFullYear()) return `${mo}-${dd} ${hh}:${mm}`;
  return `${d.getFullYear()}-${mo}-${dd}`;
}

interface SessionRow {
  session: ChatSession;
  title: string;
  time: string;
  unread: boolean;
}

const rows = computed<SessionRow[]>(() => {
  void readVersion.value;
  return sessions.value.map((session) => ({
    session,
    title: titleOf(session),
    time: formatTime(session.lastActiveAt),
    unread: isUnread(session.id, session.lastActiveAt),
  }));
});

const unreadCount = computed(() => rows.value.filter((r) => r.unread).length);
const totalMsgCount = computed(() => sessions.value.reduce((sum, s) => sum + (s.msgCount ?? 0), 0));

/* ---------------- 交互 ---------------- */

function openSession(session: ChatSession): void {
  uni.navigateTo({ url: `/subpkg-chat/session?id=${encodeURIComponent(session.id)}` });
}

/** 新建会话：先清掉 useChat 的当前会话态，免得新页面读到上一条的消息 */
function handleNew(): void {
  newSession();
  uni.navigateTo({ url: '/subpkg-chat/session' });
}

const removingId = ref('');

function handleRemove(session: ChatSession): void {
  if (removingId.value) return;
  uni.showModal({
    title: '撕掉这页？',
    content: `会话「${titleOf(session)}」的 ${session.msgCount ?? 0} 条消息会一起删掉，云端不留底。`,
    confirmText: '撕掉',
    cancelText: '留着',
    success: (res) => {
      if (res.confirm) void runRemove(session.id);
    },
  });
}

async function runRemove(id: string): Promise<void> {
  removingId.value = id;
  try {
    await removeSession(id);
    uni.vibrateShort({ type: 'light', fail: () => {} });
    say('这页撕掉了 🗑️');
  } catch (err) {
    fail(err);
  } finally {
    removingId.value = '';
  }
}

async function handleRefresh(): Promise<void> {
  if (loadingSessions.value) return;
  try {
    await fetchSessions();
    readVersion.value += 1;
    say(`值班簿刷新，共 ${sessions.value.length} 本 📒`);
  } catch (err) {
    fail(err);
  }
}

/* ---------------- 生命周期 ---------------- */

async function bootstrap(): Promise<void> {
  if (!user.value) await checkSession();
  if (!user.value) return;
  try {
    await fetchSessions();
  } catch (err) {
    fail(err);
    return;
  }
  readVersion.value += 1;
}

onShow(() => {
  void bootstrap();
});
</script>

<template>
  <view class="log">
    <view class="log-bg"></view>

    <MemeToast v-if="toastKey > 0" :key="toastKey" :message="toastMessage" @close="toastKey = 0" />
    <!-- Spec 5.2：会话内容属于隐私收集范围，进 Chat 分包先过一道授权 -->
    <PrivacyDialog scene="AI 助手对话" />

    <scroll-view scroll-y class="log-scroll">
      <view class="log-inner">
        <!-- 抬头 -->
        <view class="head">
          <view class="head-text">
            <text class="head-title">军师值班簿</text>
            <text class="head-sub">AI 助手 · 会话记录</text>
          </view>
          <view class="head-actions">
            <view class="icon-btn" @tap="handleRefresh">
              <text>↻</text>
            </view>
            <view class="btn btn--mini btn--yellow head-new" @tap="handleNew">
              <text>+ 新会话</text>
            </view>
          </view>
        </view>

        <!-- 统计条 -->
        <view v-if="user && rows.length > 0" class="stat">
          <text class="stat-cell">{{ rows.length }} 本会话</text>
          <text class="stat-dot">·</text>
          <text class="stat-cell">{{ totalMsgCount }} 条消息</text>
          <text v-if="unreadCount > 0" class="stat-dot">·</text>
          <text v-if="unreadCount > 0" class="stat-cell stat-cell--hot">{{ unreadCount }} 条有新动静</text>
        </view>

        <!-- 未登录闸门 -->
        <view v-if="!user" class="card gate">
          <text class="section-title">先登录再找军师 🔒</text>
          <text class="gate-text">对话记录跟着账号走，登录后才能翻值班簿。</text>
          <view class="btn btn--yellow gate-btn" @tap="goLogin">
            <text>去登录</text>
          </view>
        </view>

        <template v-else>
          <!-- 错误 -->
          <view v-if="error" class="error-card">
            <text>{{ error }}</text>
          </view>

          <!-- 加载中 -->
          <view v-if="loadingSessions && rows.length === 0" class="card empty">
            <text class="empty-text">正在翻值班簿… 📒</text>
          </view>

          <!-- 空态 -->
          <view v-else-if="rows.length === 0" class="card empty">
            <text class="empty-emoji">🗒️</text>
            <text class="empty-title">值班簿还是空的</text>
            <text class="empty-text">开一本新会话，问问军师今天的活怎么排；它能查任务、翻知识库、动手改。</text>
            <view class="btn btn--blue empty-btn" @tap="handleNew">
              <text>开第一本会话</text>
            </view>
          </view>

          <!-- 便签列表 -->
          <view v-else class="notes">
            <view
              v-for="(row, index) in rows"
              :key="row.session.id"
              class="note"
              :class="{ 'note--tilt-a': index % 2 === 0, 'note--tilt-b': index % 2 === 1 }"
              @tap="openSession(row.session)"
            >
              <view class="note-pin"></view>

              <view class="note-main">
                <view class="note-line">
                  <text class="note-title">{{ row.title }}</text>
                  <view v-if="row.unread" class="note-unread">
                    <text class="note-unread-text">新</text>
                  </view>
                </view>
                <text v-if="row.session.summary" class="note-summary">{{ row.session.summary }}</text>
                <view class="note-meta">
                  <text class="note-time">{{ row.time }}</text>
                  <text class="note-count">{{ row.session.msgCount ?? 0 }} 条</text>
                </view>
              </view>

              <view
                class="note-del"
                :class="{ 'note-del--busy': removingId === row.session.id }"
                @tap.stop="handleRemove(row.session)"
              >
                <text class="note-del-text">{{ removingId === row.session.id ? '…' : '✕' }}</text>
              </view>
            </view>
          </view>

          <view class="footer">
            <text class="footer-text">军师的回复由 AI 生成，动手改东西前都会先报一声</text>
          </view>
        </template>
      </view>
    </scroll-view>
  </view>
</template>

<style scoped>
.log {
  position: relative;
  height: 100vh;
  background: var(--paper);
}

/* 软木板底纹：便签钉在上面 */
.log-bg {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  background-image: radial-gradient(rgba(0, 0, 0, 0.08) 2rpx, transparent 2rpx),
    radial-gradient(rgba(255, 110, 199, 0.14) 3rpx, transparent 3rpx);
  background-size: 28rpx 28rpx, 96rpx 96rpx;
  background-position: 0 0, 14rpx 14rpx;
}

.log-scroll {
  position: relative;
  height: 100vh;
}

.log-inner {
  padding: 32rpx 28rpx 64rpx;
}

/* 抬头 */
.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16rpx;
  margin-bottom: 20rpx;
}
.head-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.head-title {
  font-family: var(--font-display);
  font-size: 48rpx;
  font-weight: 900;
  letter-spacing: 2rpx;
}
.head-sub {
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.6;
}
.head-actions {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 12rpx;
}
.head-new {
  white-space: nowrap;
}

/* 统计条 */
.stat {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10rpx;
  padding: 10rpx 18rpx;
  margin-bottom: 24rpx;
  background: var(--ink);
  border-radius: 40rpx;
  align-self: flex-start;
}
.stat-cell {
  font-size: 22rpx;
  font-weight: 900;
  color: var(--yellow);
}
.stat-cell--hot {
  color: var(--pink);
}
.stat-dot {
  font-size: 22rpx;
  color: rgba(255, 255, 255, 0.4);
}

/* 闸门 / 空态 */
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

.empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12rpx;
  padding: 48rpx 28rpx;
  text-align: center;
}
.empty-emoji {
  font-size: 72rpx;
}
.empty-title {
  font-family: var(--font-display);
  font-size: 34rpx;
  font-weight: 900;
}
.empty-text {
  font-size: 24rpx;
  font-weight: 700;
  line-height: 1.8;
  opacity: 0.7;
}
.empty-btn {
  margin-top: 12rpx;
}

/* ---------------- 便签 ---------------- */
.notes {
  display: flex;
  flex-direction: column;
  gap: 26rpx;
}
.note {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 14rpx;
  padding: 26rpx 20rpx 22rpx;
  background: #fff;
  border: 4rpx solid var(--ink);
  border-radius: 6rpx 18rpx 6rpx 18rpx;
  box-shadow: 8rpx 8rpx 0 var(--ink);
  animation: fadeIn 0.28s ease-out;
}
.note--tilt-a {
  transform: rotate(-0.7deg);
}
.note--tilt-b {
  transform: rotate(0.7deg);
}
.note:active {
  transform: translate(4rpx, 4rpx);
  box-shadow: 2rpx 2rpx 0 var(--ink);
}

/* 图钉 */
.note-pin {
  position: absolute;
  top: -12rpx;
  left: 32rpx;
  width: 26rpx;
  height: 26rpx;
  background: var(--red);
  border: 3rpx solid var(--ink);
  border-radius: 50%;
  box-shadow: 2rpx 2rpx 0 rgba(0, 0, 0, 0.3);
}

.note-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8rpx;
}
.note-line {
  display: flex;
  align-items: center;
  gap: 10rpx;
}
.note-title {
  flex: 1;
  min-width: 0;
  font-size: 30rpx;
  font-weight: 900;
  line-height: 1.4;
}
.note-unread {
  flex-shrink: 0;
  padding: 2rpx 10rpx;
  background: var(--pink);
  border: 3rpx solid var(--ink);
  border-radius: 40rpx;
  transform: rotate(6deg);
}
.note-unread-text {
  font-size: 20rpx;
  font-weight: 900;
  color: #fff;
}
.note-summary {
  font-size: 24rpx;
  font-weight: 700;
  line-height: 1.6;
  opacity: 0.68;
}
.note-meta {
  display: flex;
  align-items: center;
  gap: 14rpx;
  margin-top: 4rpx;
}
.note-time {
  font-size: 20rpx;
  font-weight: 900;
  padding: 2rpx 10rpx;
  background: var(--yellow);
  border: 2rpx solid var(--ink);
  border-radius: 4rpx;
}
.note-count {
  font-size: 20rpx;
  font-weight: 700;
  opacity: 0.5;
}

.note-del {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 52rpx;
  height: 52rpx;
  background: #fff;
  border: 3rpx solid var(--ink);
  border-radius: 10rpx;
  box-shadow: 3rpx 3rpx 0 var(--ink);
}
.note-del:active {
  transform: translate(2rpx, 2rpx);
  box-shadow: 0 0 0 var(--ink);
  background: var(--red);
}
.note-del--busy {
  opacity: 0.5;
}
.note-del-text {
  font-size: 26rpx;
  font-weight: 900;
}

.footer {
  margin-top: 40rpx;
  text-align: center;
}
.footer-text {
  font-size: 20rpx;
  font-weight: 700;
  opacity: 0.5;
}
</style>
