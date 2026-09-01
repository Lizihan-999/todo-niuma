import { computed, ref } from 'vue';

import type { AiKeyInfo, ProfilePatch, UserProfile } from '@todo/shared';

import { profileApi } from '@/api/client';

/**
 * 个人信息 + 自带军师密钥：模块级单例（与 useAuth 同款模式），
 * 顶栏徽章、设置抽屉、军师面板引导卡共享同一份状态。
 * 401 不在这里吞：ApiError 照常抛出，由调用方用 isUnauthorizedError 决定回登录态。
 */
const profile = ref<UserProfile | null>(null);
/** 头像直链缓存击穿用：每次头像变更后 +1，拼进查询参数 */
const avatarVersion = ref(0);

export function useProfile() {
	/** hasAvatar 时指向后端原图端点（时间戳防缓存）；否则空串，外层显示首字符占位 */
	const avatarUrl = computed(() =>
		profile.value?.hasAvatar ? `/api/profile/avatar?t=${avatarVersion.value}` : '',
	);

	async function fetchProfile(): Promise<void> {
		profile.value = await profileApi.get();
	}

	/** PATCH：键存在才更新，null 清除；后端回全量档案，直接替换单例 */
	async function updateProfile(patch: ProfilePatch): Promise<UserProfile> {
		profile.value = await profileApi.update(patch);
		if ('avatar' in patch) {
			// 头像换了或删了：缓存键必须失效，否则 <img> 还吃旧图
			avatarVersion.value += 1;
		}
		return profile.value;
	}

	/** 配置/更换军师密钥：后端实测通过才 201，返回掩码（永不回显明文） */
	async function setApiKey(key: string): Promise<AiKeyInfo> {
		const keyInfo = await profileApi.setApiKey(key);
		if (profile.value) profile.value.aiKey = keyInfo;
		return keyInfo;
	}

	/** 删除军师密钥：成功（204）后本地标记未配置 */
	async function removeApiKey(): Promise<void> {
		await profileApi.deleteApiKey();
		if (profile.value) profile.value.aiKey = { configured: false, masked: null };
	}

	/** 402 AI_KEY_REQUIRED 时由军师面板调用：标记钥匙缺失，触发引导卡 */
	function markAiKeyMissing(): void {
		if (profile.value) profile.value.aiKey = { configured: false, masked: null };
	}

	/** 账号切换/登出时清空：由 App 的 resetAllViews 调用 */
	function reset(): void {
		profile.value = null;
	}

	return { profile, avatarUrl, fetchProfile, updateProfile, setApiKey, removeApiKey, markAiKeyMissing, reset };
}
