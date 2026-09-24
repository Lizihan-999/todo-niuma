<script setup lang="ts">
import { computed, ref, watch, onMounted } from 'vue';
import type { CompletedFilter, Task, TaskCreateInput, TaskSortKey } from '@todo/shared';
import { isUnauthorizedError, ApiError, kbApi } from '@todo/api-core';

import LoginView from '@/components/LoginView.vue';
import MemeToast from '@/components/MemeToast.vue';
import PrivacyDialog from '@/components/PrivacyDialog.vue';
import OverdueBanner from '@/components/OverdueBanner.vue';
import TagManager from '@/components/TagManager.vue';
import FilterBar from '@/components/FilterBar.vue';
import TaskForm from '@/components/TaskForm.vue';
import TaskList from '@/components/TaskList.vue';

import { useAuth } from '@/composables/useAuth';
import { useTasks } from '@/composables/useTasks';
import { useTags } from '@/composables/useTags';
import { useProfile } from '@/composables/useProfile';
import { useAiDrafts } from '@/composables/useAiDrafts';
import { useChat } from '@/composables/useChat';
import { useVoiceInput } from '@/composables/useVoiceInput';
import { completionQuotes, pickRandom, welcomeQuotes } from '@/data/quotes';

const {
  tasks,
  displayTasks,
  loading,
  error,
  sortBy,
  order,
  overdueCount,
  fetchTasks,
  setSort,
  toggleOrder,
  createTask,
  updateTask,
  toggleComplete,
  removeTask,
  reset: resetTasks,
} = useTasks();

const {
  tags,
  activeTagId,
  fetchTags,
  createTag,
  updateTag,
  removeTag,
  setActiveTag,
  reset: resetTags,
} = useTags();

const { user, checking, checkSession, logout, markLoggedOut } = useAuth();
const { fetchProfile, reset: resetProfile } = useProfile();
const { clear: clearAiDrafts } = useAiDrafts();
const { clear: clearChat } = useChat();
const { resetVoice } = useVoiceInput();

const completedFilter = ref<CompletedFilter>('all');
const editing = ref<Task | null>(null);
const toastMessage = ref('');
const toastKey = ref(0);
const bootError = ref('');

const showOverdueBanner = computed(() => overdueCount.value > 0);
const activeTag = computed(() => tags.value.find((t) => t.id === activeTagId.value));

function showToast(message: string): void {
  toastMessage.value = message;
  toastKey.value += 1;
}

function resetAllViews(): void {
  resetTasks();
  resetTags();
  resetProfile();
  clearAiDrafts();
  completedFilter.value = 'all';
  editing.value = null;
  bootError.value = '';
  clearChat();
  resetVoice();
}

function buildFilter(): { tagId?: string; completed?: boolean } {
  return {
    tagId: activeTagId.value,
    completed: completedFilter.value === 'all' ? undefined : completedFilter.value === 'done',
  };
}

async function refreshTasks(): Promise<void> {
  await fetchTasks(buildFilter());
}

async function boot(): Promise<void> {
  bootError.value = '';
  const results = await Promise.allSettled([fetchTags(), refreshTasks(), fetchProfile()]);
  if (results.some((r) => r.status === 'rejected' && isUnauthorizedError(r.reason))) {
    sessionExpired();
    return;
  }
  if (results[0].status === 'rejected') {
    bootError.value = '标签间塌房了，稍后再试';
  }
}

function sessionExpired(): void {
  if (!user.value) return;
  markLoggedOut();
  showToast('登录已失效，请重新打卡 🕐');
}

watch(user, (next, prev) => {
  if ((next?.id ?? null) === (prev?.id ?? null)) return;
  resetAllViews();
  if (next) {
    showToast(pickRandom(welcomeQuotes));
    void boot();
  }
});

onMounted(async () => {
  await checkSession();
});

watch([activeTagId, completedFilter], () => {
  if (!user.value) return;
  void refreshTasks().catch((err: unknown) => {
    if (isUnauthorizedError(err)) sessionExpired();
  });
});

async function handleLogout(): Promise<void> {
  await logout();
  showToast('已打卡下班，牛马保重 🌙');
}

async function handleToggle(task: Task): Promise<void> {
  const wasCompleted = task.completed;
  try {
    await toggleComplete(task);
    if (completedFilter.value !== 'all' || activeTagId.value) {
      await refreshTasks();
    }
    if (!wasCompleted) {
      showToast(pickRandom(completionQuotes));
    }
  } catch (err) {
    if (isUnauthorizedError(err)) { sessionExpired(); return; }
    showToast(`翻车了：${error.value}`);
  }
}

function startEdit(task: Task): void {
  editing.value = task;
}

async function handleSubmit(payload: TaskCreateInput): Promise<void> {
  try {
    if (editing.value) {
      await updateTask(editing.value.id, {
        ...payload,
        description: payload.description ?? null,
        dueDate: payload.dueDate ?? null,
      });
      editing.value = null;
      showToast('改好了，这活焕然一新 ✨');
    } else {
      await createTask(payload);
      showToast('新活已上架，开干！💪');
    }
  } catch (err) {
    if (isUnauthorizedError(err)) { sessionExpired(); return; }
    showToast(`翻车了：${error.value}`);
  }
}

async function handleRemove(task: Task): Promise<void> {
  const res = await new Promise<boolean>((resolve) => {
    uni.showModal({
      title: '确认',
      content: '确定把这个活送走？',
      success: (r) => resolve(r.confirm),
      fail: () => resolve(false),
    });
  });
  if (!res) return;
  try {
    await removeTask(task.id);
    if (editing.value?.id === task.id) editing.value = null;
    showToast('这个活已被体面地送走 🕊️');
  } catch (err) {
    if (isUnauthorizedError(err)) { sessionExpired(); return; }
    showToast(`送不走：${error.value}`);
  }
}

async function handleSinkTask(task: Task): Promise<void> {
  try {
    const title = task.title.slice(0, 80);
    const content = (task.description ? `${task.title}\n${task.description}` : task.title).slice(0, 2000);
    await kbApi.create({ source: 'task', title, content, sourceRef: task.id });
    showToast('这活已沉淀进知识库，军师记小本本了 📚');
  } catch (err) {
    if (isUnauthorizedError(err)) { sessionExpired(); return; }
    showToast(err instanceof ApiError ? `沉淀失败：${err.message}` : '沉淀翻车了，稍后再试 🥲');
  }
}

function handleSort(key: TaskSortKey): void {
  void setSort(key).catch((err: unknown) => {
    if (isUnauthorizedError(err)) sessionExpired();
  });
}

function handleToggleOrder(): void {
  void toggleOrder().catch((err: unknown) => {
    if (isUnauthorizedError(err)) sessionExpired();
  });
}

function handleRetry(): void {
  void refreshTasks().catch((err: unknown) => {
    if (isUnauthorizedError(err)) sessionExpired();
  });
}

async function handleCreateTag(name: string): Promise<void> {
  try {
    await createTag({ name });
    showToast('新标签到货 🏷️');
  } catch (err) {
    if (isUnauthorizedError(err)) { sessionExpired(); return; }
    showToast(err instanceof Error ? err.message : '标签创建失败');
  }
}

async function handleRenameTag(id: string, name: string): Promise<void> {
  try {
    await updateTag(id, { name });
  } catch (err) {
    if (isUnauthorizedError(err)) { sessionExpired(); return; }
    showToast(err instanceof Error ? err.message : '标签改名失败');
  }
}

async function handleRemoveTag(id: string): Promise<void> {
  try {
    await removeTag(id);
    await refreshTasks();
  } catch (err) {
    if (isUnauthorizedError(err)) { sessionExpired(); return; }
    showToast(err instanceof Error ? err.message : '标签撕不掉');
  }
}
</script>

<template>
  <view class="page">
    <MemeToast
      v-if="toastMessage"
      :key="toastKey"
      :message="toastMessage"
      @close="toastMessage = ''"
    />
    <!-- 不传 scene：首页不主动弹，只当隐私弹窗的渲染出口（详见 PrivacyDialog 注释） -->
    <PrivacyDialog />

    <!-- 探测登录态 -->
    <view v-if="checking" class="boot-screen">
      <text class="boot-text">正在打卡…</text>
      <text class="boot-sub">牛马身份核验中 🪪</text>
    </view>

    <!-- 未登录 -->
    <LoginView v-else-if="!user" />

    <!-- 已登录主界面 -->
    <scroll-view v-else scroll-y class="main-scroll">
      <view class="content">
        <view class="hero">
          <text class="hero-title">牛马待办</text>
          <view class="hero-actions">
            <view class="btn btn--mini btn--pink" @tap="handleLogout">
              <text>下班打卡 🏃</text>
            </view>
          </view>
          <text class="hero-subtitle">干完这单就下班 · 每一块砖都算数 🧱</text>
        </view>

        <OverdueBanner v-if="showOverdueBanner" :count="overdueCount" />

        <view v-if="bootError" class="error-card">
          <text>💥 {{ bootError }}</text>
        </view>

        <TagManager
          class="card"
          :tags="tags"
          :active-tag-id="activeTagId"
          @select="setActiveTag"
          @create="handleCreateTag"
          @rename="handleRenameTag"
          @remove="handleRemoveTag"
        />

        <FilterBar
          class="card"
          :value="completedFilter"
          :active-tag="activeTag"
          @change="completedFilter = $event"
          @clear-tag="setActiveTag(undefined)"
        />

        <TaskForm
          :key="editing ? editing.id : 'new'"
          :initial="editing ?? undefined"
          :tags="tags"
          :submit-text="editing ? '改好了 ✔' : '上架新活 📦'"
          @submit="handleSubmit"
          @cancel="editing = null"
        />

        <view v-if="error" class="error-card">
          <text>💥 拉取翻车：{{ error }}</text>
          <view class="btn btn--mini retry-btn" @tap="handleRetry">
            <text>再冲一次</text>
          </view>
        </view>

        <TaskList
          :tasks="displayTasks"
          :tags="tags"
          :loading="loading"
          :sort-by="sortBy"
          :order="order"
          @sort="handleSort"
          @toggle-order="handleToggleOrder"
          @toggle="handleToggle"
          @edit="startEdit"
          @remove="handleRemove"
          @sink="handleSinkTask"
        />

        <view class="footer">
          <text class="footer-text">牛马待办 · 搬砖有排面，摸鱼有底线 🐟</text>
        </view>
      </view>
    </scroll-view>
  </view>
</template>

<style scoped>
.page {
  min-height: 100vh;
  background: var(--paper);
}
.boot-screen {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 200rpx 0;
}
.boot-text {
  font-size: 36rpx;
  font-weight: 900;
}
.boot-sub {
  font-size: 26rpx;
  opacity: 0.7;
  margin-top: 12rpx;
}
.main-scroll {
  height: 100vh;
}
.content {
  padding: 24rpx 24rpx 120rpx;
}
.hero {
  margin-bottom: 28rpx;
}
.hero-title {
  display: block;
  font-size: 52rpx;
  font-weight: 900;
  letter-spacing: 4rpx;
  color: var(--pink);
  text-shadow: 4rpx 4rpx 0 var(--ink);
}
.hero-actions {
  display: flex;
  gap: 12rpx;
  margin-top: 16rpx;
}
.hero-subtitle {
  display: block;
  font-size: 24rpx;
  font-weight: 700;
  opacity: 0.75;
  margin-top: 12rpx;
}
.footer {
  text-align: center;
  padding: 40rpx 0 20rpx;
}
.footer-text {
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.6;
}
.retry-btn {
  margin-top: 12rpx;
}
</style>
