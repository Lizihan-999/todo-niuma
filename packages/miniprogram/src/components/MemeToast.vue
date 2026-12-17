<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';

defineProps<{
  message: string;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
}>();

const leaving = ref(false);
let hideTimer: ReturnType<typeof setTimeout> | undefined;
let closeTimer: ReturnType<typeof setTimeout> | undefined;

onMounted(() => {
  hideTimer = setTimeout(() => {
    leaving.value = true;
    closeTimer = setTimeout(() => emit('close'), 300);
  }, 2500);
});

onBeforeUnmount(() => {
  if (hideTimer) clearTimeout(hideTimer);
  if (closeTimer) clearTimeout(closeTimer);
});
</script>

<template>
  <view class="meme-toast" :class="{ leaving }">
    <text>{{ message }}</text>
  </view>
</template>

<style scoped>
.meme-toast {
  position: fixed;
  top: 120rpx;
  left: 50%;
  transform: translateX(-50%);
  z-index: 9999;
  padding: 20rpx 36rpx;
  background: var(--ink);
  color: var(--yellow);
  font-weight: 900;
  font-size: 28rpx;
  border-radius: 16rpx;
  box-shadow: 0 8rpx 32rpx rgba(0, 0, 0, 0.3);
  animation: slideUp 0.3s ease-out;
  transition: opacity 0.3s, transform 0.3s;
  max-width: 80vw;
  text-align: center;
}
.meme-toast.leaving {
  opacity: 0;
  transform: translateX(-50%) translateY(-20rpx);
}
</style>
