<script setup lang="ts">
import { onLaunch, onShow, onHide } from '@dcloudio/uni-app';
import { initApi } from '@/api/adapter';
import { registerPrivacyHandler } from '@/utils/privacy';

// 开发环境用本地地址（微信开发者工具勾选"不校验合法域名"时可连本地）
const BASE_URL = 'http://localhost:3301';

onLaunch(() => {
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
