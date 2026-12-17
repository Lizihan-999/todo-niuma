<script setup lang="ts">
import { onLaunch, onShow, onHide } from '@dcloudio/uni-app';
import { initApi } from '@/api/adapter';
import { registerPrivacyHandler } from '@/utils/privacy';

// 优先读取构建时注入的 VITE_API_BASE_URL；仅本地开发默认回退 http://localhost:3301
const ENV_BASE_URL = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim().replace(/\/+$/, '');
const BASE_URL = ENV_BASE_URL || 'http://localhost:3301';

onLaunch(() => {
  // #ifdef MP-WEIXIN
  try {
    const envVersion = uni.getAccountInfoSync?.()?.miniProgram?.envVersion;
    if ((envVersion === 'release' || envVersion === 'trial') && /localhost|127\.0\.0\.1/.test(BASE_URL)) {
      console.error('[miniprogram] 体验版/正式版禁止使用本地 BASE_URL，请配置 VITE_API_BASE_URL');
    }
  } catch {
    // 忽略部分运行环境无 getAccountInfoSync
  }
  // #endif
  initApi(BASE_URL);
  // Spec 5.2：注册了 onNeedPrivacyAuthorization 之后微信就不再弹官方框，
  // 必须由 PrivacyDialog 接管，所以这一步和挂载弹窗是成对的，不能只做一个。
  registerPrivacyHandler();
  console.log('[miniprogram] App Launch, API initialized');
});
onShow(() => {
  console.log('[miniprogram] App Show');
});
onHide(() => {
  console.log('[miniprogram] App Hide');
});
</script>

<style>
@import './styles/variables.css';
@import './styles/global.css';
</style>
