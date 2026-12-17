<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { onShow } from '@dcloudio/uni-app';

import {
  PRIVACY_COLLECTS,
  PRIVACY_POLICY_URL,
  ensurePrivacyAuthorized,
  resolvePrivacy,
  usePrivacy,
} from '@/utils/privacy';

const props = defineProps<{
  /**
   * 触发场景，写在弹窗抬头。
   * 给了 scene = 进页面就主动问一次（Spec 5.2 要求“首次使用 AI/Chat/KB 前触发”）；
   * 不给 scene = 只当渲染出口，等微信自己回调 onNeedPrivacyAuthorization 时才弹。
   * 后者很重要：注册了 handler 微信就不再弹官方框，所以每个页面都得挂一份，
   * 否则在没挂的页面上碰隐私接口（比如选图）会永久卡在等待里。
   */
  scene?: string;
}>();

const { visible, contractName, refused, scene: sceneLabel } = usePrivacy();

const headline = computed(() => props.scene || sceneLabel.value || 'AI 相关功能');

/**
 * 微信要求「同意」必须由 open-type="agreePrivacyAuthorization" 的真按钮触发，
 * 平台才认这次授权，所以这里不能用项目里惯用的 view.btn。
 */
const AGREE_BUTTON_ID = 'privacy-agree-btn';

function handleAgree(): void {
  resolvePrivacy('agree', AGREE_BUTTON_ID);
}

function handleDisagree(): void {
  resolvePrivacy('disagree');
}

/** 遮罩上吃掉 touchmove，防止背景页面跟着滚；必须是个真函数，.stop 才会编译成 catchtouchmove */
function noop(): void {
  /* noop */
}

/**
 * 进敏感页面就主动问一次。已经同意过的话 getPrivacySetting 会直接放行，
 * 这只是个廉价的幂等检查，不会重复弹。
 * onShow 在子组件里不一定被触发（uni-app 的页面生命周期主要给页面用），
 * 所以 onMounted 也挂一份兜底，两者指向同一个函数。
 */
function check(): void {
  if (!props.scene) return;
  void ensurePrivacyAuthorized(props.scene);
}

onMounted(check);
onShow(check);
</script>

<template>
  <view v-if="visible" class="pv-layer">
    <!-- 遮罩和卡片做平级兄弟，不能把卡片套在遮罩里：
         否则 @touchmove.stop 会顺手把卡片里 scroll-view 的滑动也吃掉 -->
    <view class="pv-mask" @touchmove.stop.prevent="noop"></view>

    <view class="pv-card">
      <view class="pv-stripe"></view>

      <view class="pv-head">
        <text class="pv-emoji">🔒</text>
        <view class="pv-head-text">
          <text class="pv-title">隐私保护提示</text>
          <text class="pv-sub">用「{{ headline }}」之前，得先跟你交代清楚</text>
        </view>
      </view>

      <view v-if="contractName" class="pv-contract">
        <text class="pv-contract-label">协议</text>
        <text class="pv-contract-name" user-select>{{ contractName }}</text>
      </view>

      <scroll-view scroll-y class="pv-body">
        <text class="pv-section">我们会收集这些</text>
        <view class="pv-list">
          <view v-for="(item, index) in PRIVACY_COLLECTS" :key="index" class="pv-row">
            <text class="pv-dot">●</text>
            <text class="pv-row-text" user-select>{{ item }}</text>
          </view>
        </view>

        <text class="pv-section">用来干什么</text>
        <text class="pv-para">
          只用于把待办、知识库和 AI 助手跑起来。语音转写、图片识别这类活会把内容发给阿里云百炼（通义千问）处理，除此之外不往第三方递。AI 生成的内容都会打上「AI 生成」标签，你自己核实后再用。
        </text>

        <text class="pv-section">你的权利</text>
        <text class="pv-para">
          随时能删——任务、笔记、会话、头像、API 密钥都有删除入口；换账号或登出会把本地缓存一并清空。
        </text>

        <view class="pv-policy">
          <text class="pv-policy-url" user-select>{{ PRIVACY_POLICY_URL }}</text>
        </view>
        <text class="pv-hint">小程序打不开站外链接，长按上面那行可以选中复制，到浏览器里看全文。</text>
      </scroll-view>

      <!-- 只有“上次拒了、这次又弹”时才看得见（resolvePrivacy 会把弹窗关掉） -->
      <text v-if="refused" class="pv-refused">
        上次你选了「先不用」，录音、选图/拍照那些一直被微信挡着。这次点同意就能用了。
      </text>

      <view class="pv-foot">
        <view class="pv-btn pv-btn--no" @tap="handleDisagree">
          <text>先不用</text>
        </view>
        <button
          :id="AGREE_BUTTON_ID"
          class="pv-btn pv-btn--yes"
          open-type="agreePrivacyAuthorization"
          @agreeprivacyauthorization="handleAgree"
        >
          同意并继续
        </button>
      </view>
    </view>
  </view>
</template>

<style scoped>
.pv-layer {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 10000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40rpx;
  box-sizing: border-box;
}
.pv-mask {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.62);
}

.pv-card {
  position: relative;
  z-index: 1;
  width: 100%;
  max-width: 640rpx;
  max-height: 84vh;
  display: flex;
  flex-direction: column;
  background: var(--card-bg);
  border: 4rpx solid var(--ink);
  border-radius: 20rpx 8rpx 20rpx 8rpx;
  box-shadow: 10rpx 10rpx 0 var(--ink);
  overflow: hidden;
  animation: pv-pop 0.26s cubic-bezier(0.34, 1.56, 0.64, 1);
}
@keyframes pv-pop {
  from {
    opacity: 0;
    transform: scale(0.86) rotate(-2deg);
  }
  to {
    opacity: 1;
    transform: scale(1) rotate(0deg);
  }
}

.pv-stripe {
  height: 14rpx;
  background: repeating-linear-gradient(
    45deg,
    var(--yellow) 0,
    var(--yellow) 20rpx,
    var(--ink) 20rpx,
    var(--ink) 40rpx
  );
}

.pv-head {
  display: flex;
  align-items: center;
  gap: 16rpx;
  padding: 26rpx 26rpx 18rpx;
}
.pv-emoji {
  font-size: 48rpx;
  line-height: 1;
}
.pv-head-text {
  flex: 1;
  min-width: 0;
}
.pv-title {
  display: block;
  font-family: var(--font-display);
  font-size: 36rpx;
  font-weight: 900;
  letter-spacing: 2rpx;
}
.pv-sub {
  display: block;
  margin-top: 6rpx;
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.66;
}

.pv-contract {
  display: flex;
  align-items: center;
  gap: 12rpx;
  margin: 0 26rpx 16rpx;
  padding: 10rpx 16rpx;
  background: var(--blue);
  border: 3rpx solid var(--ink);
  border-radius: 10rpx;
  box-shadow: 4rpx 4rpx 0 var(--ink);
}
.pv-contract-label {
  flex-shrink: 0;
  font-size: 20rpx;
  font-weight: 900;
  color: #fff;
}
.pv-contract-name {
  flex: 1;
  min-width: 0;
  font-size: 22rpx;
  font-weight: 700;
  color: #fff;
  word-break: break-all;
}

.pv-body {
  flex: 1;
  min-height: 0;
  max-height: 46vh;
  padding: 0 26rpx;
  box-sizing: border-box;
}
.pv-section {
  display: block;
  margin: 18rpx 0 10rpx;
  font-size: 24rpx;
  font-weight: 900;
  letter-spacing: 1rpx;
}

.pv-list {
  border: 3rpx solid var(--ink);
  border-radius: 12rpx;
  background: #fff;
  padding: 12rpx 16rpx;
}
.pv-row {
  display: flex;
  align-items: flex-start;
  gap: 10rpx;
  padding: 6rpx 0;
}
.pv-dot {
  flex-shrink: 0;
  font-size: 16rpx;
  line-height: 1.7;
  color: var(--pink);
}
.pv-row-text {
  flex: 1;
  min-width: 0;
  font-size: 23rpx;
  line-height: 1.6;
  font-weight: 600;
}

.pv-para {
  display: block;
  font-size: 23rpx;
  line-height: 1.68;
  opacity: 0.82;
}

.pv-policy {
  display: flex;
  align-items: center;
  gap: 12rpx;
  margin-top: 12rpx;
  padding: 12rpx 16rpx;
  background: var(--yellow);
  border: 3rpx solid var(--ink);
  border-radius: 12rpx;
  box-shadow: 4rpx 4rpx 0 var(--ink);
}
.pv-policy-url {
  flex: 1;
  min-width: 0;
  font-size: 21rpx;
  font-weight: 700;
  word-break: break-all;
}
.pv-hint {
  display: block;
  margin: 10rpx 0 20rpx;
  font-size: 20rpx;
  opacity: 0.58;
  line-height: 1.6;
}

.pv-refused {
  display: block;
  margin: 0 26rpx;
  padding: 12rpx 16rpx;
  font-size: 20rpx;
  line-height: 1.6;
  color: var(--red);
  font-weight: 700;
  background: #fff0f0;
  border: 3rpx solid var(--red);
  border-radius: 10rpx;
}

.pv-foot {
  display: flex;
  gap: 16rpx;
  padding: 20rpx 26rpx 26rpx;
  border-top: 4rpx dashed var(--ink);
  background: var(--paper);
}
.pv-btn {
  flex: 1;
  height: 84rpx;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 28rpx;
  font-weight: 900;
  border: 4rpx solid var(--ink);
  border-radius: 14rpx 6rpx 14rpx 6rpx;
  box-shadow: 5rpx 5rpx 0 var(--ink);
  padding: 0;
  margin: 0;
  line-height: 84rpx;
}
.pv-btn--no {
  background: #fff;
  color: var(--ink);
}
.pv-btn--yes {
  background: var(--green);
  color: var(--ink);
}
/* 干掉微信 button 自带的灰边 */
.pv-btn--yes::after {
  border: none;
}
.pv-btn:active {
  transform: translate(3rpx, 3rpx);
  box-shadow: 2rpx 2rpx 0 var(--ink);
}
</style>
