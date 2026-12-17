import { ref, watch } from 'vue';
import { queryClient } from '../lib/queryClient';

import type { AuthUser, LoginInput, RegisterInput } from '@todo/shared';

import { authApi } from '@/api/client';

/**
 * 登录态为模块级单例：凭证存于后端 httpOnly cookie，前端只持有 user 信息，
 * 任何组件调用 useAuth() 拿到的是同一份状态。
 */
const user = ref<AuthUser | null>(null);
const checking = ref(true);
export const authEpoch = ref(0);
watch(
	user,
	(next, previous) => {
		if (next?.id === previous?.id) return;
		authEpoch.value += 1;
		for (const name of ['profile', 'tags']) {
			void queryClient.cancelQueries({ queryKey: [name] });
			queryClient.removeQueries({ queryKey: [name] });
		}
	},
	{ flush: 'sync' },
);

export function useAuth() {
	/** 启动探测一次登录态：401 → 静默置未登录，不打扰用户 */
	async function checkSession(): Promise<void> {
		checking.value = true;
		try {
			user.value = await authApi.me();
		} catch {
			// 网络异常等也不卡在探测上：按未登录处理，登录页照常可用
			user.value = null;
		} finally {
			checking.value = false;
		}
	}

	async function login(input: LoginInput): Promise<AuthUser> {
		user.value = await authApi.login(input);
		return user.value;
	}

	async function register(input: RegisterInput): Promise<AuthUser> {
		user.value = await authApi.register(input);
		return user.value;
	}

	/** 登出：请求失败也照常清本地登录态（大不了下次 401 再回登录页） */
	async function logout(): Promise<void> {
		try {
			await authApi.logout();
		} finally {
			user.value = null;
		}
	}

	/** 业务请求收到 401（登录失效）时由外部调用：直接重置为未登录态 */
	function markLoggedOut(): void {
		user.value = null;
	}

	return { user, checking, checkSession, login, register, logout, markLoggedOut };
}
