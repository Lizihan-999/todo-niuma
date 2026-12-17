<script setup lang="ts">
import { ref } from 'vue';
import { overdueQuotes, pickRandom } from '@/data/quotes';

defineProps<{
  count: number;
}>();

const quote = ref(pickRandom(overdueQuotes));
</script>

<template>
  <view class="overdue-banner">
    <text class="banner-emoji">🚨</text>
    <text class="banner-text">牛马警告：有 {{ count }} 个活逾期了 · {{ quote }}</text>
  </view>
</template>

<style scoped>
.overdue-banner {
  display: flex;
  align-items: center;
  gap: 12rpx;
  padding: 20rpx 24rpx;
  background: var(--red);
  color: #fff;
  font-weight: 900;
  font-size: 26rpx;
  border: 4rpx solid var(--ink);
  border-radius: 16rpx 6rpx 16rpx 6rpx;
  box-shadow: 6rpx 6rpx 0 var(--ink);
  margin-bottom: 24rpx;
  animation: shake 2.4s ease-in-out infinite;
}
.banner-emoji {
  font-size: 36rpx;
}
.banner-text {
  flex: 1;
}
</style>
