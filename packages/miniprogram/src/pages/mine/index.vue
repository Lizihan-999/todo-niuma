<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { authApi, isUnauthorizedError, profileApi, type AiUsageSummary, type FeedbackCategory } from '@todo/api-core';

import MemeToast from '@/components/MemeToast.vue';
import PrivacyDialog from '@/components/PrivacyDialog.vue';
import { useAiDrafts } from '@/composables/useAiDrafts';
import { useAuth } from '@/composables/useAuth';
import { useChat } from '@/composables/useChat';
import { useKb } from '@/composables/useKb';
import { useProfile } from '@/composables/useProfile';
import { useTags } from '@/composables/useTags';
import { useTasks } from '@/composables/useTasks';
import { downloadAuthedImage } from '@/utils/authedImage';
import { clearChatRead } from '@/utils/chatRead';

/* ---------------- 契约 ---------------- */

const APP_VERSION = '1.0.0';
/** 工牌底部装饰条码的竖条宽度序列（纯视觉，确定性数组避免每次渲染跳动） */
const BAR_WIDTHS = [3, 1, 2, 1, 4, 1, 2, 3, 1, 2, 1, 4, 2, 1, 3, 1, 2, 4, 1, 2, 3, 1, 2, 1];

/* ---------------- 全局态 ---------------- */

const { user, checking, checkSession, wxLogin, logout, markLoggedOut } = useAuth();
const { profile, avatarUrl, fetchProfile, reset: resetProfile } = useProfile();
const { tasks, fetchTasks, reset: resetTasks } = useTasks();
const { reset: resetTags } = useTags();
const { reset: resetKb } = useKb();
const { clear: clearDrafts } = useAiDrafts();
const { clear: clearChat } = useChat();

const toastMessage = ref('');
const toastKey = ref(0);

function say(message: string): void {
  toastMessage.value = message;
  toastKey.value += 1;
}

/** 换账号/登出必须清干净所有单例态，否则上一账号的任务、草稿、会话会串台 */
function clearLocal(): void {
  resetTasks();
  resetTags();
  resetKb();
  resetProfile();
  clearDrafts();
  clearChat();
  clearChatRead();
  avatarSrc.value = '';
}

function sessionExpired(): void {
  markLoggedOut();
  clearLocal();
  say('登录已失效，重新打卡上岗 🕐');
}

/** 统一错误出口：401 落回未登录态，其余梗语 toast */
function fail(err: unknown): void {
  if (isUnauthorizedError(err)) {
    sessionExpired();
    return;
  }
  say(err instanceof Error && err.message ? err.message : '翻车了，稍后再试 🫠');
}

/* ---------------- 工牌字段 ---------------- */

/**
 * 后端 UserProfile 只有 displayName / motto / hasAvatar / aiKey，AuthUser 只有 id / username，
 * 全链路都没有 email 字段，故工牌上以 @username 充当账号标识（不臆造邮箱）。
 */
const displayName = computed(() => profile.value?.displayName?.trim() || user.value?.username || '无名牛马');
const accountText = computed(() => (user.value ? `@${user.value.username}` : '未登录'));
const motto = computed(() => profile.value?.motto?.trim() ?? '');
const badgeNo = computed(() =>
  user.value ? user.value.id.replace(/-/g, '').slice(0, 8).toUpperCase() : '--------',
);
const initial = computed(() => displayName.value.slice(0, 1).toUpperCase());
const keyConfigured = computed(() => profile.value?.aiKey.configured === true);
const keyMasked = computed(() => profile.value?.aiKey.masked ?? '');
const keyChipText = computed(() => (keyConfigured.value ? keyMasked.value || '已配置' : '未配置'));

/**
 * 头像地址是 requireAuth 接口，`<image>` 带不上 token，
 * 必须先 downloadFile 落到本地临时路径才能显示（失败一律退回首字母占位）。
 */
const avatarSrc = ref('');

async function loadAvatar(): Promise<void> {
  const url = avatarUrl.value;
  if (!url) {
    avatarSrc.value = '';
    return;
  }
  try {
    avatarSrc.value = await downloadAuthedImage(url);
  } catch {
    avatarSrc.value = '';
  }
}

// avatarUrl 随 hasAvatar 与 avatarVersion 变化（改完头像会自动 +1 触发重下）
watch(avatarUrl, () => {
  void loadAvatar();
});

/* ---------------- 每日打卡徽章 ---------------- */

/** streak/doneToday 是后端在 recurrence === 'daily' 的任务上派生的只读字段 */
const dailyTasks = computed(() => tasks.value.filter((t) => t.recurrence === 'daily'));
const dailyTotal = computed(() => dailyTasks.value.length);
const doneTodayCount = computed(() => dailyTasks.value.filter((t) => t.doneToday === true).length);
const bestStreak = computed(() => dailyTasks.value.reduce((max, t) => Math.max(max, t.streak ?? 0), 0));

const medal = computed(() => {
  const s = bestStreak.value;
  if (s >= 30) return { emoji: '🏆', label: '铁打的牛马', tone: 'gold', hint: `连续打卡 ${s} 天，建议给自己放个假` };
  if (s >= 7) return { emoji: '🔥', label: '连击选手', tone: 'pink', hint: `连续打卡 ${s} 天，势头正猛` };
  if (s >= 3) return { emoji: '🌱', label: '有点起色', tone: 'green', hint: `连续打卡 ${s} 天，再撑四天解锁 🔥` };
  if (s >= 1) return { emoji: '🐣', label: '刚起步', tone: 'blue', hint: '开了个头，明天记得回来打卡' };
  return { emoji: '🫥', label: '还没开张', tone: 'gray', hint: '建一条「每日待办」就能攒连击' };
});

const allDoneToday = computed(() => dailyTotal.value > 0 && doneTodayCount.value >= dailyTotal.value);

/* ---------------- 微信登录 / 切换账号 ---------------- */

const wxBusy = ref(false);

function handleWx(): void {
  if (wxBusy.value) return;
  if (user.value) {
    // 已登录再点 = 顶号，必须二次确认（本地草稿会被清掉）
    uni.showModal({
      title: '切换账号？',
      content: `微信一键登录会顶掉当前账号「${user.value.username}」，未提交的 AI 草稿也会一并清空。`,
      confirmText: '继续登录',
      cancelText: '再想想',
      success: (res) => {
        if (res.confirm) void runWxLogin(true);
      },
    });
    return;
  }
  void runWxLogin(false);
}

async function runWxLogin(switched: boolean): Promise<void> {
  wxBusy.value = true;
  try {
    const account = await wxLogin();
    clearLocal();
    await Promise.all([fetchProfile().catch(() => {}), fetchTasks({ completed: false }).catch(() => {})]);
    uni.vibrateShort({ type: 'medium', fail: () => {} });
    say(switched ? `已切到「${account.username}」，工牌换新 🪪` : `微信登录成功，「${account.username}」上岗 🪪`);
  } catch (err) {
    fail(err);
  } finally {
    wxBusy.value = false;
  }
}

/* ---------------- 登出 ---------------- */

const loggingOut = ref(false);

function handleLogout(): void {
  if (!user.value || loggingOut.value) return;
  uni.showModal({
    title: '下班打卡？',
    content: '登出会清掉本地登录态；任务、知识库、对话都在云端，重新登录即可取回。',
    confirmText: '登出',
    cancelText: '再干会儿',
    success: (res) => {
      if (res.confirm) void runLogout();
    },
  });
}

async function runLogout(): Promise<void> {
  loggingOut.value = true;
  try {
    await logout();
  } catch {
    // 网络失败也要落地登出：否则会出现「看着登录、请求全 401」的僵尸态
    markLoggedOut();
  } finally {
    clearLocal();
    loggingOut.value = false;
    say('已下班，工牌收回 👋');
  }
}

/* ---------------- 导航 ---------------- */

function goChat(): void {
  uni.navigateTo({ url: '/subpkg-chat/index' });
}

function goProfile(): void {
  uni.navigateTo({ url: '/subpkg-settings/profile' });
}

function goApiKey(): void {
  uni.navigateTo({ url: '/subpkg-settings/apikey' });
}

function goHome(): void {
  uni.switchTab({ url: '/pages/index/index' });
}

/* ---------------- 上线合规：用量 / 反馈 / 导出 / 解绑 / 注销 ---------------- */

const aiUsage = ref<AiUsageSummary | null>(null);
const feedbackCategories: Array<{ value: FeedbackCategory; label: string }> = [
  { value: 'bug', label: '功能异常' },
  { value: 'ai_quality', label: 'AI 生成质量' },
  { value: 'feature', label: '产品建议' },
  { value: 'privacy', label: '隐私与合规' },
  { value: 'other', label: '其他' },
];
const feedbackCatIndex = ref(0);
const feedbackContent = ref('');
const feedbackBusy = ref(false);
const actionBusy = ref(false);

function onFeedbackCatChange(e: { detail?: { value?: unknown } }): void {
  const idx = Number(e.detail?.value ?? 0);
  feedbackCatIndex.value = Number.isFinite(idx) && idx >= 0 && idx < feedbackCategories.length ? idx : 0;
}

async function handleSubmitFeedback(): Promise<void> {
  const content = feedbackContent.value.trim();
  if (!content || feedbackBusy.value) {
    if (!content) say('先写点反馈内容再提交 📝');
    return;
  }
  feedbackBusy.value = true;
  try {
    await profileApi.submitFeedback({
      category: feedbackCategories[feedbackCatIndex.value].value,
      content,
    });
    feedbackContent.value = '';
    say('反馈已收到，感谢你的建议 🙏');
  } catch (err) {
    fail(err);
  } finally {
    feedbackBusy.value = false;
  }
}

async function handleExportData(): Promise<void> {
  if (actionBusy.value) return;
  actionBusy.value = true;
  try {
    const exported = await profileApi.exportData();
    const json = JSON.stringify(exported, null, 2);
    const wxRuntime = (globalThis as {
      wx?: {
        env?: { USER_DATA_PATH?: string };
        getFileSystemManager?: () => { writeFileSync?: (p: string, d: string, enc: string) => void };
        shareFileMessage?: (opts: { filePath: string; fileName?: string }) => void;
      };
    }).wx;
    if (json.length > 50_000 && wxRuntime?.env?.USER_DATA_PATH && wxRuntime.getFileSystemManager) {
      const filePath = `${wxRuntime.env.USER_DATA_PATH}/todo-export-${Date.now()}.json`;
      wxRuntime.getFileSystemManager().writeFileSync?.(filePath, json, 'utf8');
      wxRuntime.shareFileMessage?.({ filePath, fileName: 'todo-export.json' });
      say(`导出内容较长（${json.length} 字），已保存为临时文件 📦`);
      return;
    }
    uni.setClipboardData({
      data: json.slice(0, 60_000),
      success: () =>
        say(
          json.length > 60_000
            ? `导出内容已截断前 60000 字到剪贴板，完整数据建议用网页端导出 📦`
            : '个人数据 JSON 已复制到剪贴板 📦',
        ),
      fail: () => say('剪贴板写入失败，建议稍后重试'),
    });
  } catch (err) {
    fail(err);
  } finally {
    actionBusy.value = false;
  }
}

function handleUnbindWechat(): void {
  if (actionBusy.value) return;
  uni.showModal({
    title: '解除微信绑定？',
    content: '解除后可使用用户名与密码登录；纯微信注册账号建议直接注销。',
    confirmText: '确认解绑',
    cancelText: '取消',
    success: async (res) => {
      if (!res.confirm) return;
      actionBusy.value = true;
      try {
        await authApi.unbindWechat();
        say('已解除微信绑定 🔓');
      } catch (err) {
        fail(err);
      } finally {
        actionBusy.value = false;
      }
    },
  });
}

function handleDeleteAccount(): void {
  if (actionBusy.value) return;
  uni.showModal({
    title: '永久注销账号？',
    content: '不可撤销！将永久删除全部待办、标签、知识库、记忆与对话记录。',
    confirmText: '确认注销',
    cancelText: '再想想',
    success: async (res) => {
      if (!res.confirm) return;
      actionBusy.value = true;
      try {
        await profileApi.deleteAccount();
        markLoggedOut();
        clearLocal();
        say('账号已永久注销 👋');
      } catch (err) {
        fail(err);
      } finally {
        actionBusy.value = false;
      }
    },
  });
}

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
  await loadAvatar();
  void profileApi.aiUsage().then((u) => { aiUsage.value = u; }).catch(() => {});
  try {
    await fetchTasks({ completed: false });
  } catch (err) {
    // 任务拉不到不影响工牌展示，只在 401 时落回未登录
    if (isUnauthorizedError(err)) sessionExpired();
  }
}

onShow(() => {
  void bootstrap();
});
</script>

<template>
  <view class="mine">
    <view class="mine-bg"></view>

    <MemeToast v-if="toastKey > 0" :key="toastKey" :message="toastMessage" @close="toastKey = 0" />
    <!-- 不传 scene：不主动弹，只当隐私弹窗的渲染出口（详见 PrivacyDialog 注释） -->
    <PrivacyDialog />

    <scroll-view scroll-y class="mine-scroll">
      <view class="mine-inner">
        <!-- 页头 -->
        <view class="head">
          <text class="head-title">我的工牌</text>
          <text class="head-sub">牛马待办 · 人事处</text>
        </view>

        <!-- 会话校验中 -->
        <view v-if="checking" class="card loading-card">
          <text class="loading-text">正在核验工牌… 🔍</text>
        </view>

        <!-- 工牌卡 -->
        <view v-else class="badge" :class="{ 'badge--ghost': !user }">
          <view class="badge-hole"></view>
          <view class="badge-top">
            <text class="badge-org">NIUMA · STAFF</text>
            <text class="badge-no">NO.{{ badgeNo }}</text>
          </view>

          <view class="badge-body">
            <view class="avatar-frame">
              <image v-if="avatarSrc" class="avatar" :src="avatarSrc" mode="aspectFill" />
              <view v-else class="avatar avatar--empty">
                <text class="avatar-initial">{{ initial }}</text>
              </view>
              <view v-if="keyConfigured" class="avatar-stamp">
                <text class="avatar-stamp-text">钥匙 ✓</text>
              </view>
            </view>

            <view class="badge-info">
              <text class="badge-name">{{ displayName }}</text>
              <text class="badge-account">{{ accountText }}</text>
              <text v-if="motto" class="badge-motto">「{{ motto }}」</text>
              <text v-else class="badge-motto badge-motto--empty">还没写座右铭，去个人设置补一句</text>
            </view>
          </view>

          <view class="badge-foot">
            <view class="barcode">
              <view
                v-for="(w, i) in BAR_WIDTHS"
                :key="i"
                class="bar"
                :style="`width:${w}rpx`"
              ></view>
            </view>
            <text class="badge-ver">v{{ APP_VERSION }}</text>
          </view>
        </view>

        <!-- 未登录闸门 -->
        <view v-if="!checking && !user" class="card gate">
          <text class="section-title">先领个工牌 🪪</text>
          <text class="gate-text">登录后任务、知识库、AI 军师才会跟着你走。微信一键登录最快，账号密码登录去首页。</text>
          <view class="gate-actions">
            <view class="btn btn--yellow gate-btn" :class="{ 'btn--busy': wxBusy }" @tap="handleWx">
              <text>{{ wxBusy ? '微信对接中…' : '微信一键登录' }}</text>
            </view>
            <view class="btn btn--mini gate-btn" @tap="goHome">
              <text>账号密码登录</text>
            </view>
          </view>
        </view>

        <template v-if="user">
          <!-- 每日打卡 -->
          <view class="card streak" :class="`streak--${medal.tone}`">
            <view class="streak-head">
              <text class="section-title">每日打卡</text>
              <view class="medal">
                <text class="medal-emoji">{{ medal.emoji }}</text>
                <text class="medal-label">{{ medal.label }}</text>
              </view>
            </view>

            <view class="streak-grid">
              <view class="streak-cell">
                <text class="streak-num">{{ bestStreak }}</text>
                <text class="streak-label">最长连击 / 天</text>
              </view>
              <view class="streak-cell">
                <text class="streak-num">{{ doneTodayCount }}</text>
                <text class="streak-label">今日已打勾</text>
              </view>
              <view class="streak-cell">
                <text class="streak-num">{{ dailyTotal }}</text>
                <text class="streak-label">每日待办</text>
              </view>
            </view>

            <view v-if="allDoneToday" class="streak-done">
              <text class="streak-done-text">今天的活全干完了，收工 🎉</text>
            </view>
            <text class="streak-hint">{{ medal.hint }}</text>
          </view>

          <!-- 微信绑定 -->
          <view class="card">
            <text class="section-title">账号</text>
            <view class="wx-row">
              <view class="wx-text">
                <text class="wx-title">微信一键登录 / 切换账号</text>
                <text class="wx-sub">当前账号：{{ accountText }}</text>
              </view>
              <view class="btn btn--mini btn--green wx-btn" :class="{ 'btn--busy': wxBusy }" @tap="handleWx">
                <text>{{ wxBusy ? '对接中…' : '微信登录' }}</text>
              </view>
            </view>
          </view>

          <!-- 设置入口 -->
          <view class="card">
            <text class="section-title">设置</text>
            <view class="menu">
              <view class="menu-item" @tap="goChat">
                <view class="menu-icon menu-icon--blue"><text class="menu-icon-text">💬</text></view>
                <view class="menu-text">
                  <text class="menu-title">AI 助手对话</text>
                  <text class="menu-sub">军师陪聊 · 工具轨迹 · 长期记忆</text>
                </view>
                <text class="menu-arrow">›</text>
              </view>

              <view class="menu-item" @tap="goProfile">
                <view class="menu-icon menu-icon--pink"><text class="menu-icon-text">🪪</text></view>
                <view class="menu-text">
                  <text class="menu-title">个人资料</text>
                  <text class="menu-sub">昵称 · 座右铭 · 头像</text>
                </view>
                <text class="menu-arrow">›</text>
              </view>

              <view class="menu-item" @tap="goApiKey">
                <view class="menu-icon menu-icon--yellow"><text class="menu-icon-text">🔑</text></view>
                <view class="menu-text">
                  <text class="menu-title">AI API Key</text>
                  <text class="menu-sub">百炼密钥 · 军师开工的前提</text>
                </view>
                <view class="chip menu-chip" :class="{ active: keyConfigured }">
                  <text>{{ keyChipText }}</text>
                </view>
                <text class="menu-arrow">›</text>
              </view>
            </view>

            <view class="dashed-sep"></view>
            <text class="muted">密钥永不回显明文，只给掩码；所有 AI 生成内容都会标注来源。</text>
          </view>

          <!-- 登出 -->
          <view class="btn btn--pink logout" :class="{ 'btn--busy': loggingOut }" @tap="handleLogout">
            <text>{{ loggingOut ? '正在下班…' : '登出 · 下班打卡' }}</text>
          </view>

          <!-- 用量、反馈与隐私管理 -->
          <view v-if="aiUsage" class="card">
            <text class="section-title">今日 AI 用量</text>
            <text class="muted">
              对话 {{ aiUsage.usedToday.chatCalls }} 次（共享余 {{ aiUsage.remainingSharedQuota.chatCalls }}/{{ aiUsage.limits.dailyChatLimit }}） · 规划 {{ aiUsage.usedToday.planCalls }} 次（共享余 {{ aiUsage.remainingSharedQuota.planCalls }}/{{ aiUsage.limits.dailyPlanLimit }}）
            </text>
          </view>

          <view class="card">
            <text class="section-title">意见反馈与隐私管理</text>
            <picker
              mode="selector"
              :range="feedbackCategories.map((c) => c.label)"
              :value="feedbackCatIndex"
              @change="onFeedbackCatChange"
            >
              <view class="wx-row">
                <text class="wx-title">反馈类型</text>
                <text class="wx-sub">{{ feedbackCategories[feedbackCatIndex].label }} ▾</text>
              </view>
            </picker>
            <textarea
              v-model="feedbackContent"
              class="input"
              maxlength="1000"
              placeholder="遇到问题或有建议？写在这里反馈给我们（≤1000字）"
            />
            <view class="btn btn--mini btn--green" :class="{ 'btn--busy': feedbackBusy }" @tap="handleSubmitFeedback">
              <text>{{ feedbackBusy ? '提交中…' : '提交反馈 📮' }}</text>
            </view>
            <view class="dashed-sep"></view>
            <view class="gate-actions">
              <view class="btn btn--mini btn--yellow" @tap="handleExportData">
                <text>导出个人数据 📦</text>
              </view>
              <view class="btn btn--mini" @tap="handleUnbindWechat">
                <text>解除微信绑定 🔓</text>
              </view>
              <view class="btn btn--mini btn--pink" @tap="handleDeleteAccount">
                <text>注销账号 🗑️</text>
              </view>
            </view>
          </view>
        </template>

        <view class="footer">
          <text class="footer-text">牛马待办 v{{ APP_VERSION }} · 干完活记得喝水 💧</text>
        </view>
      </view>
    </scroll-view>
  </view>
</template>

<style scoped>
.mine {
  position: relative;
  height: 100vh;
  background: var(--paper);
}

/* 斜纹 + 网点底纹：工牌挂在人事部背景墙上的感觉 */
.mine-bg {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  background-image: repeating-linear-gradient(
      -45deg,
      rgba(255, 215, 0, 0.16) 0,
      rgba(255, 215, 0, 0.16) 12rpx,
      transparent 12rpx,
      transparent 36rpx
    ),
    radial-gradient(rgba(0, 0, 0, 0.09) 2rpx, transparent 2rpx);
  background-size: auto, 32rpx 32rpx;
}

.mine-scroll {
  position: relative;
  height: 100vh;
}

.mine-inner {
  padding: 32rpx 28rpx 64rpx;
}

/* 页头 */
.head {
  display: flex;
  align-items: baseline;
  gap: 16rpx;
  margin-bottom: 28rpx;
}
.head-title {
  font-family: var(--font-display);
  font-size: 52rpx;
  font-weight: 900;
  letter-spacing: 2rpx;
  color: var(--ink);
}
.head-sub {
  font-size: 22rpx;
  font-weight: 900;
  letter-spacing: 2rpx;
  padding: 4rpx 12rpx;
  background: var(--ink);
  color: var(--yellow);
  border-radius: 6rpx;
}

.loading-card {
  text-align: center;
}
.loading-text {
  font-weight: 900;
  font-size: 28rpx;
}

/* ---------------- 工牌 ---------------- */
.badge {
  position: relative;
  padding: 28rpx 26rpx 22rpx;
  margin: 12rpx 0 32rpx;
  background: #fff;
  border: 5rpx solid var(--ink);
  border-radius: 24rpx 10rpx 24rpx 10rpx;
  box-shadow: 10rpx 10rpx 0 var(--ink);
  transform: rotate(-1.4deg);
}
.badge--ghost {
  background: repeating-linear-gradient(
    45deg,
    #fff 0,
    #fff 16rpx,
    #f2f2f2 16rpx,
    #f2f2f2 32rpx
  );
}

/* 挂绳孔 */
.badge-hole {
  position: absolute;
  top: -14rpx;
  left: 50%;
  width: 96rpx;
  height: 26rpx;
  margin-left: -48rpx;
  background: var(--paper);
  border: 5rpx solid var(--ink);
  border-radius: 20rpx;
}

.badge-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 14rpx;
  border-bottom: 4rpx dashed var(--ink);
}
.badge-org {
  font-size: 22rpx;
  font-weight: 900;
  letter-spacing: 4rpx;
  color: var(--ink);
  opacity: 0.7;
}
.badge-no {
  font-size: 22rpx;
  font-weight: 900;
  letter-spacing: 2rpx;
  padding: 2rpx 10rpx;
  background: var(--yellow);
  border: 3rpx solid var(--ink);
  border-radius: 6rpx;
}

.badge-body {
  display: flex;
  align-items: center;
  gap: 24rpx;
  padding: 26rpx 0 20rpx;
}

.avatar-frame {
  position: relative;
  flex-shrink: 0;
  width: 148rpx;
  height: 148rpx;
}
.avatar {
  width: 148rpx;
  height: 148rpx;
  border: 4rpx solid var(--ink);
  border-radius: 16rpx 6rpx 16rpx 6rpx;
  box-shadow: 5rpx 5rpx 0 var(--ink);
  background: var(--paper);
}
.avatar--empty {
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--pink);
}
.avatar-initial {
  font-family: var(--font-display);
  font-size: 64rpx;
  font-weight: 900;
  color: #fff;
}

/* 印章：钥匙已配 */
.avatar-stamp {
  position: absolute;
  right: -18rpx;
  bottom: -12rpx;
  padding: 4rpx 10rpx;
  background: var(--green);
  border: 3rpx solid var(--ink);
  border-radius: 40rpx;
  transform: rotate(-12deg);
  box-shadow: 3rpx 3rpx 0 var(--ink);
}
.avatar-stamp-text {
  font-size: 20rpx;
  font-weight: 900;
  letter-spacing: 1rpx;
}

.badge-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6rpx;
}
.badge-name {
  font-family: var(--font-display);
  font-size: 40rpx;
  font-weight: 900;
  line-height: 1.25;
  color: var(--ink);
}
.badge-account {
  font-size: 24rpx;
  font-weight: 700;
  color: var(--blue);
}
.badge-motto {
  font-size: 22rpx;
  font-weight: 700;
  color: var(--ink);
  opacity: 0.7;
}
.badge-motto--empty {
  opacity: 0.4;
}

.badge-foot {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16rpx;
  padding-top: 14rpx;
  border-top: 4rpx dashed var(--ink);
}
.barcode {
  display: flex;
  align-items: flex-end;
  gap: 4rpx;
  height: 44rpx;
}
.bar {
  height: 44rpx;
  background: var(--ink);
}
.badge-ver {
  font-size: 20rpx;
  font-weight: 900;
  letter-spacing: 1rpx;
  opacity: 0.55;
}

/* ---------------- 未登录闸门 ---------------- */
.gate {
  background: var(--yellow);
  animation: slideUp 0.3s ease-out;
}
.gate-text {
  display: block;
  font-size: 26rpx;
  font-weight: 700;
  margin-bottom: 22rpx;
}
.gate-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 16rpx;
}
.gate-btn {
  flex: 1;
  min-width: 220rpx;
}

/* ---------------- 打卡徽章 ---------------- */
.streak {
  background: var(--card-bg);
}
.streak--gold { border-left: 16rpx solid var(--yellow); }
.streak--pink { border-left: 16rpx solid var(--pink); }
.streak--green { border-left: 16rpx solid var(--green); }
.streak--blue { border-left: 16rpx solid var(--blue); }
.streak--gray { border-left: 16rpx solid #bbb; }

.streak-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16rpx;
  margin-bottom: 20rpx;
}
.streak-head .section-title {
  margin: 0;
}
.medal {
  display: flex;
  align-items: center;
  gap: 8rpx;
  padding: 6rpx 16rpx;
  background: var(--ink);
  border-radius: 40rpx;
  transform: rotate(2deg);
}
.medal-emoji {
  font-size: 26rpx;
}
.medal-label {
  font-size: 22rpx;
  font-weight: 900;
  letter-spacing: 1rpx;
  color: var(--yellow);
}

.streak-grid {
  display: flex;
  gap: 14rpx;
}
.streak-cell {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4rpx;
  padding: 18rpx 8rpx;
  background: #fff;
  border: 4rpx solid var(--ink);
  border-radius: 14rpx 6rpx 14rpx 6rpx;
  box-shadow: 4rpx 4rpx 0 var(--ink);
}
.streak-num {
  font-family: var(--font-display);
  font-size: 48rpx;
  font-weight: 900;
  line-height: 1;
}
.streak-label {
  font-size: 20rpx;
  font-weight: 700;
  opacity: 0.65;
  text-align: center;
}

.streak-done {
  margin-top: 18rpx;
  padding: 12rpx 18rpx;
  background: var(--green);
  border: 3rpx solid var(--ink);
  border-radius: 12rpx;
  animation: fadeIn 0.3s ease-out;
}
.streak-done-text {
  font-size: 24rpx;
  font-weight: 900;
}
.streak-hint {
  display: block;
  margin-top: 14rpx;
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.6;
}

/* ---------------- 微信行 ---------------- */
.wx-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18rpx;
}
.wx-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4rpx;
}
.wx-title {
  font-size: 28rpx;
  font-weight: 900;
}
.wx-sub {
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.6;
}
.wx-btn {
  flex-shrink: 0;
}

/* ---------------- 菜单 ---------------- */
.menu {
  display: flex;
  flex-direction: column;
}
.menu-item {
  display: flex;
  align-items: center;
  gap: 18rpx;
  padding: 20rpx 4rpx;
  border-bottom: 3rpx dashed rgba(0, 0, 0, 0.18);
}
.menu-item:last-child {
  border-bottom: none;
}
.menu-item:active {
  background: rgba(255, 215, 0, 0.28);
}
.menu-icon {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 68rpx;
  height: 68rpx;
  border: 4rpx solid var(--ink);
  border-radius: 16rpx 6rpx 16rpx 6rpx;
  box-shadow: 4rpx 4rpx 0 var(--ink);
}
.menu-icon--blue { background: var(--blue); }
.menu-icon--pink { background: var(--pink); }
.menu-icon--yellow { background: var(--yellow); }
.menu-icon-text {
  font-size: 32rpx;
}
.menu-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4rpx;
}
.menu-title {
  font-size: 28rpx;
  font-weight: 900;
}
.menu-sub {
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.6;
}
.menu-chip {
  flex-shrink: 0;
  max-width: 200rpx;
  overflow: hidden;
}
.menu-arrow {
  flex-shrink: 0;
  font-size: 40rpx;
  font-weight: 900;
  line-height: 1;
  opacity: 0.4;
}

/* ---------------- 登出 ---------------- */
.logout {
  display: flex;
  width: 100%;
  margin-top: 8rpx;
  box-sizing: border-box;
}

.btn--busy {
  opacity: 0.55;
}

.footer {
  margin-top: 36rpx;
  text-align: center;
}
.footer-text {
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.5;
}
</style>
