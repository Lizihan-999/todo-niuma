<script setup lang="ts">
import { computed } from 'vue';
import type { Tag, Task } from '@todo/shared';
import { isOverdueTask } from '@/composables/useTasks';
import { tagColorOf } from '@/utils/tagColor';

const props = defineProps<{
  task: Task;
  tags: Tag[];
}>();

const emit = defineEmits<{
  (e: 'toggle', task: Task): void;
  (e: 'edit', task: Task): void;
  (e: 'remove', task: Task): void;
  (e: 'sink', task: Task): void;
}>();

const overdue = computed(() => isOverdueTask(props.task));
const taskTags = computed(() => props.tags.filter((t) => props.task.tagIds.includes(t.id)));

const priorityMeta: Record<string, { label: string; cls: string }> = {
  high: { label: '火烧眉毛 🔥', cls: 'p-high' },
  medium: { label: '正常搬砖 🧱', cls: 'p-medium' },
  low: { label: '不急，先摸鱼 🐟', cls: 'p-low' },
};
</script>

<template>
  <view class="task-item" :class="{ done: task.completed, overdue }">
    <view
      class="check-big"
      :class="{ checked: task.completed }"
      @tap="emit('toggle', task)"
    >
      <text v-if="task.completed" class="check-icon">✔</text>
    </view>

    <view class="task-body">
      <text class="task-title">{{ task.title }}</text>
      <text v-if="task.description" class="task-desc">{{ task.description }}</text>
      <view class="task-meta">
        <text class="badge" :class="priorityMeta[task.priority].cls">
          {{ priorityMeta[task.priority].label }}
        </text>
        <text v-if="task.recurrence === 'daily'" class="badge badge-daily">🔁 每日</text>
        <text v-if="task.recurrence === 'daily' && task.streak" class="badge badge-daily">🔥 连续 {{ task.streak }} 天</text>
        <text v-if="task.dueDate" class="task-due" :class="{ 'due-overdue': overdue }">
          📅 {{ task.dueDate }}<text v-if="overdue"> · 已逾期</text>
        </text>
        <view v-for="tag in taskTags" :key="tag.id" class="chip chip--sm">
          <view class="dot" :style="{ background: tagColorOf(tag) }"></view>
          <text>{{ tag.name }}</text>
        </view>
      </view>
    </view>

    <view class="task-actions">
      <view
        v-if="task.completed"
        class="icon-btn"
        @tap="emit('sink', task)"
      >
        <text>📚</text>
      </view>
      <view class="icon-btn" @tap="emit('edit', task)">
        <text>✏️</text>
      </view>
      <view class="icon-btn" @tap="emit('remove', task)">
        <text>🗑️</text>
      </view>
    </view>
  </view>
</template>

<style scoped>
.task-item {
  display: flex;
  align-items: flex-start;
  gap: 16rpx;
  padding: 24rpx;
  background: var(--card-bg);
  border: 4rpx solid var(--ink);
  border-radius: 16rpx 6rpx 16rpx 6rpx;
  box-shadow: 6rpx 6rpx 0 var(--ink);
  margin-bottom: 20rpx;
  transition: opacity 0.2s;
}
.task-item.done {
  opacity: 0.6;
}
.task-item.overdue {
  border-color: var(--red);
}

.check-big {
  flex-shrink: 0;
  width: 56rpx;
  height: 56rpx;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 4rpx solid var(--ink);
  border-radius: 50%;
  background: #fff;
  font-size: 28rpx;
}
.check-big.checked {
  background: var(--green);
}
.check-icon {
  font-size: 28rpx;
  font-weight: 900;
}

.task-body {
  flex: 1;
  min-width: 0;
}
.task-title {
  display: block;
  font-size: 30rpx;
  font-weight: 900;
  word-break: break-all;
}
.task-desc {
  display: block;
  font-size: 24rpx;
  opacity: 0.7;
  margin-top: 6rpx;
  word-break: break-all;
}
.task-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10rpx;
  margin-top: 12rpx;
  align-items: center;
}

.badge {
  display: inline-block;
  padding: 4rpx 12rpx;
  font-size: 20rpx;
  font-weight: 700;
  border-radius: 8rpx;
  border: 2rpx solid var(--ink);
}
.p-high { background: #ffe0e0; }
.p-medium { background: #fff8e0; }
.p-low { background: #e0ffe0; }
.badge-daily { background: #e0f0ff; }

.task-due {
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.8;
}
.due-overdue {
  color: var(--red);
  font-weight: 900;
}

.task-actions {
  display: flex;
  flex-direction: column;
  gap: 10rpx;
  flex-shrink: 0;
}
</style>
