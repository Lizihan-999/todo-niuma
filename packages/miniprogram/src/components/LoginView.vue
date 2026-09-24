<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { useAuth } from '@/composables/useAuth';
import { loginComfortQuotes, pickRandom } from '@/data/quotes';

const { login, register, wxLogin } = useAuth();

type Mode = 'login' | 'register';

const mode = ref<Mode>('login');
const form = reactive({ username: '', password: '' });
const submitting = ref(false);
const errorText = ref('');
const comfort = ref('');

const isLogin = computed(() => mode.value === 'login');
const title = computed(() => (isLogin.value ? '牛马打卡处' : '新马报到处'));
const submitText = computed(() =>
  submitting.value ? '打卡机运转中…' : isLogin.value ? '打卡！🕐' : '入职！📝',
);

function switchMode(next: Mode): void {
  if (mode.value === next || submitting.value) return;
  mode.value = next;
  errorText.value = '';
}

function failWith(message: string): void {
  errorText.value = message;
  comfort.value = pickRandom(loginComfortQuotes);
}

async function handleSubmit(): Promise<void> {
  if (submitting.value) return;
  errorText.value = '';
  const username = form.username.trim();
  if (!username) {
    failWith('工号不能是空气');
    return;
  }
  if (!form.password) {
    failWith('暗号不能为空');
    return;
  }
  submitting.value = true;
  try {
    const input = { username, password: form.password };
    if (isLogin.value) {
      await login(input);
    } else {
      await register(input);
    }
    form.password = '';
  } catch (err) {
    failWith(err instanceof Error && err.message ? err.message : '打卡机冒烟了，再试试');
  } finally {
    submitting.value = false;
  }
}

async function handleWxLogin(): Promise<void> {
  if (submitting.value) return;
  submitting.value = true;
  errorText.value = '';
  try {
    await wxLogin();
  } catch (err) {
    failWith(err instanceof Error && err.message ? err.message : '微信登录翻车了');
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <view class="login-stage">
    <view class="login-card">
      <text class="login-title">{{ title }}</text>
      <text class="login-sub">先打卡，再搬砖 · 每一块砖都有考勤 🧱</text>

      <view class="login-tabs">
        <view
          class="login-tab"
          :class="{ active: isLogin }"
          @tap="switchMode('login')"
        >
          <text>打卡登录</text>
        </view>
        <view
          class="login-tab"
          :class="{ active: !isLogin }"
          @tap="switchMode('register')"
        >
          <text>新马注册</text>
        </view>
      </view>

      <view class="form-grid">
        <view class="field">
          <text class="field-label">工号（用户名）</text>
          <input
            v-model="form.username"
            class="input"
            type="text"
            placeholder="如：niuma001"
            :disabled="submitting"
          />
        </view>
        <view class="field">
          <text class="field-label">暗号（密码）</text>
          <input
            v-model="form.password"
            class="input"
            type="text"
            password
            placeholder="悄悄话，别念出声"
            :disabled="submitting"
            @confirm="handleSubmit"
          />
        </view>

        <view v-if="errorText" class="login-error">
          <text>💥 {{ errorText }}</text>
          <text class="login-comfort">{{ comfort }}</text>
        </view>

        <view
          class="btn login-submit"
          :class="isLogin ? 'btn--yellow' : 'btn--green'"
          @tap="handleSubmit"
        >
          <text>{{ submitText }}</text>
        </view>

        <view class="wx-divider">
          <view class="wx-line"></view>
          <text class="wx-or">或</text>
          <view class="wx-line"></view>
        </view>

        <view class="btn btn--green wx-login-btn" @tap="handleWxLogin">
          <text>微信一键登录 💚</text>
        </view>

        <view class="login-switch">
          <text>{{ isLogin ? '还没有工号？' : '已有工号？' }}</text>
          <text class="link-btn" @tap="switchMode(isLogin ? 'register' : 'login')">
            {{ isLogin ? '去注册一个 →' : '直接去打卡 →' }}
          </text>
        </view>
      </view>
    </view>

    <text class="login-hint">☁️ 数据已上云，换设备同账号同步</text>
  </view>
</template>

<style scoped>
.login-stage {
  padding: 60rpx 32rpx;
  display: flex;
  flex-direction: column;
  align-items: center;
}
.login-card {
  width: 100%;
  padding: 48rpx 40rpx 40rpx;
  background: var(--card-bg);
  border: 6rpx solid var(--ink);
  border-radius: 32rpx 12rpx 32rpx 12rpx;
  box-shadow: 12rpx 12rpx 0 var(--ink);
}
.login-title {
  display: block;
  font-size: 64rpx;
  font-weight: 900;
  line-height: 1.2;
  letter-spacing: 4rpx;
  color: var(--pink);
  text-shadow: 6rpx 6rpx 0 var(--ink);
}
.login-sub {
  display: block;
  margin: 20rpx 0 32rpx;
  font-weight: 900;
  font-size: 26rpx;
  opacity: 0.82;
}
.login-tabs {
  display: flex;
  gap: 20rpx;
  margin-bottom: 32rpx;
}
.login-tab {
  flex: 1;
  padding: 18rpx 0;
  text-align: center;
  font-size: 28rpx;
  font-weight: 900;
  letter-spacing: 2rpx;
  color: var(--ink);
  background: #fff;
  border: 4rpx solid var(--ink);
  border-radius: 16rpx 6rpx 16rpx 6rpx;
  box-shadow: 6rpx 6rpx 0 var(--ink);
}
.login-tab.active {
  background: var(--ink);
  color: var(--yellow);
}
.field-label {
  display: block;
  font-size: 24rpx;
  font-weight: 900;
  margin-bottom: 8rpx;
  opacity: 0.8;
}
.login-submit {
  width: 100%;
  padding: 24rpx 0;
  font-size: 32rpx;
  text-align: center;
}
.login-error {
  padding: 16rpx 24rpx;
  font-weight: 900;
  color: #fff;
  background: var(--red);
  border: 4rpx solid var(--ink);
  border-radius: 12rpx;
  box-shadow: 4rpx 4rpx 0 var(--ink);
  margin-bottom: 20rpx;
  animation: shake 2.4s ease-in-out infinite;
}
.login-comfort {
  display: block;
  margin-top: 8rpx;
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.92;
}
.wx-divider {
  display: flex;
  align-items: center;
  gap: 16rpx;
  margin: 28rpx 0;
}
.wx-line {
  flex: 1;
  height: 2rpx;
  background: var(--ink);
  opacity: 0.2;
}
.wx-or {
  font-size: 24rpx;
  font-weight: 700;
  opacity: 0.6;
}
.wx-login-btn {
  width: 100%;
  padding: 24rpx 0;
  font-size: 30rpx;
  text-align: center;
}
.login-switch {
  display: flex;
  justify-content: center;
  gap: 8rpx;
  margin-top: 24rpx;
  font-weight: 900;
  font-size: 26rpx;
}
.link-btn {
  color: var(--blue);
  font-weight: 900;
  text-decoration: underline;
}
.login-hint {
  margin-top: 32rpx;
  text-align: center;
  font-size: 24rpx;
  font-weight: 700;
  opacity: 0.75;
}
</style>
