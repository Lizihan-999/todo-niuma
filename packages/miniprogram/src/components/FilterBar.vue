<script setup lang="ts">
import type { CompletedFilter, Tag } from '@todo/shared';
import { tagColorOf } from '@/utils/tagColor';

defineProps<{
  value: CompletedFilter;
  activeTag?: Tag;
}>();

const emit = defineEmits<{
  (e: 'change', value: CompletedFilter): void;
  (e: 'clearTag'): void;
}>();

const options: { key: CompletedFilter; label: string }[] = [
  { key: 'all', label: '全部 📋' },
  { key: 'active', label: '未完成 🏃' },
  { key: 'done', label: '已完成 🎉' },
];
</script>

<template>
  <view class="filter-wrap">
    <text class="section-title">筛选面板 🎛️</text>

    <view class="filter-seg">
      <view
        v-for="opt in options"
        :key="opt.key"
        class="btn btn--mini"
        :class="{ active: value === opt.key }"
        @tap="emit('change', opt.key)"
      >
        <text>{{ opt.label }}</text>
      </view>
    </view>

    <view class="dashed-sep"></view>

    <view v-if="activeTag" class="filter-tag-line">
      <text>正在筛：</text>
      <view class="chip active">
        <view class="dot" :style="{ background: tagColorOf(activeTag) }"></view>
        <text>{{ activeTag.name }}</text>
        <text class="chip-x" @tap="emit('clearTag')">✕</text>
      </view>
    </view>
    <text v-else class="filter-tag-line muted">没筛标签，全部牛马都在岗</text>
  </view>
</template>

<style scoped>
.filter-wrap {
  padding: 4rpx 0;
}
.filter-seg {
  display: flex;
  gap: 12rpx;
  flex-wrap: wrap;
}
.filter-tag-line {
  display: flex;
  align-items: center;
  gap: 10rpx;
  font-size: 26rpx;
  font-weight: 700;
}
.chip-x {
  font-size: 24rpx;
  padding: 0 8rpx;
  opacity: 0.7;
}
</style>
