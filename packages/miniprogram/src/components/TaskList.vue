<script setup lang="ts">
import type { SortOrder, Tag, Task, TaskSortKey } from '@todo/shared';
import TaskItem from './TaskItem.vue';

defineProps<{
  tasks: Task[];
  tags: Tag[];
  loading: boolean;
  sortBy: TaskSortKey;
  order: SortOrder;
}>();

const emit = defineEmits<{
  (e: 'sort', key: TaskSortKey): void;
  (e: 'toggleOrder'): void;
  (e: 'toggle', task: Task): void;
  (e: 'edit', task: Task): void;
  (e: 'remove', task: Task): void;
  (e: 'sink', task: Task): void;
}>();

const sortOptions: { key: TaskSortKey; label: string }[] = [
  { key: 'priority', label: '优先级' },
  { key: 'dueDate', label: '截止日期' },
  { key: 'createdAt', label: '创建时间' },
];
</script>

<template>
  <view class="card list-card">
    <view class="list-toolbar">
      <text class="section-title">牛马任务清单 📋</text>
      <view class="sort-group">
        <view
          v-for="opt in sortOptions"
          :key="opt.key"
          class="btn btn--mini"
          :class="{ active: sortBy === opt.key }"
          @tap="emit('sort', opt.key)"
        >
          <text>{{ opt.label }}</text>
        </view>
        <view class="btn btn--mini" @tap="emit('toggleOrder')">
          <text>{{ order === 'asc' ? '升序 ⬆' : '降序 ⬇' }}</text>
        </view>
      </view>
    </view>

    <view class="dashed-sep"></view>

    <text v-if="loading" class="list-loading">牛马正在狂奔加载… 🏃💨</text>
    <text v-else-if="tasks.length === 0" class="list-empty">当前没有牛马任务，摸鱼合法化 🐟</text>
    <view v-else class="task-list">
      <TaskItem
        v-for="task in tasks"
        :key="task.id"
        :task="task"
        :tags="tags"
        @toggle="(t: Task) => emit('toggle', t)"
        @edit="(t: Task) => emit('edit', t)"
        @remove="(t: Task) => emit('remove', t)"
        @sink="(t: Task) => emit('sink', t)"
      />
    </view>
  </view>
</template>

<style scoped>
.list-toolbar {
  display: flex;
  flex-direction: column;
  gap: 16rpx;
}
.sort-group {
  display: flex;
  flex-wrap: wrap;
  gap: 12rpx;
}
.list-loading,
.list-empty {
  display: block;
  text-align: center;
  padding: 40rpx 0;
  font-weight: 700;
  font-size: 28rpx;
  opacity: 0.7;
}
.task-list {
  margin-top: 8rpx;
}
</style>
