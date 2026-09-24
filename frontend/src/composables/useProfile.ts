import { computed, ref } from 'vue';

import { useMutation, useQuery } from '@tanstack/vue-query';

import type { AiKeyInfo, ProfilePatch, UserProfile } from '@todo/shared';

import { profileApi } from '@/api/client';
import { queryClient } from '@/lib/queryClient';

const PROFILE_KEY = ['profile'] as const;

/** 头像直链缓存击穿用：每次头像变更后 +1，拼进查询参数（纯 UI 状态，非服务端数据） */
const avatarVersion = ref(0);

/**
 * 个人信息 + 自带军师密钥：通过 Vue Query 缓存实现模块级单例语义，
 * 顶栏徽章、设置抽屉、军师面板引导卡共享同一份状态。
 * 401 不在这里吞：ApiError 照常抛出，由调用方用 isUnauthorizedError 决定回登录态。
 */
export function useProfile() {
	// --- Query：个人档案（手动触发，与原 fetchProfile() 语义一致） ---
	const { data, refetch } = useQuery(
		{
			queryKey: PROFILE_KEY,
			queryFn: () => profileApi.get(),
			enabled: false,
			staleTime: 0,
			gcTime: 0,
			retry: false,
		},
		queryClient,
	);

	/** 对外暴露的 profile：与原版 Ref<UserProfile | null> 语义一致 */
	const profile = computed((): UserProfile | null => data.value ?? null);

	/** hasAvatar 时指向后端原图端点（时间戳防缓存）；否则空串，外层显示首字符占位 */
	const avatarUrl = computed(() =>
		profile.value?.hasAvatar ? `/api/profile/avatar?t=${avatarVersion.value}` : '',
	);

	async function fetchProfile(): Promise<void> {
		const result = await refetch();
		if (result.error) throw result.error;
	}

	// --- Mutations ---

	/** PATCH：键存在才更新，null 清除；后端回全量档案，直接替换缓存 */
	const updateMutation = useMutation(
		{
			mutationFn: (patch: ProfilePatch) => profileApi.update(patch),
			onSuccess: (updated, patch) => {
				queryClient.setQueryData<UserProfile>(PROFILE_KEY, updated);
				if ('avatar' in patch) {
					// 头像换了或删了：缓存键必须失效，否则 <img> 还吃旧图
					avatarVersion.value += 1;
				}
			},
		},
		queryClient,
	);

	async function updateProfile(patch: ProfilePatch): Promise<UserProfile> {
		return await updateMutation.mutateAsync(patch);
	}

	/** 配置/更换军师密钥：后端实测通过才 201，返回掩码（永不回显明文） */
	const setKeyMutation = useMutation(
		{
			mutationFn: (key: string) => profileApi.setApiKey(key),
			onSuccess: (keyInfo) => {
				queryClient.setQueryData<UserProfile>(PROFILE_KEY, (old) =>
					old ? { ...old, aiKey: keyInfo } : old,
				);
			},
		},
		queryClient,
	);

	async function setApiKey(key: string): Promise<AiKeyInfo> {
		return await setKeyMutation.mutateAsync(key);
	}

	/** 删除军师密钥：成功（204）后本地标记未配置 */
	const removeKeyMutation = useMutation(
		{
			mutationFn: () => profileApi.deleteApiKey(),
			onSuccess: () => {
				queryClient.setQueryData<UserProfile>(PROFILE_KEY, (old) =>
					old ? { ...old, aiKey: { configured: false, masked: null } } : old,
				);
			},
		},
		queryClient,
	);

	async function removeApiKey(): Promise<void> {
		await removeKeyMutation.mutateAsync();
	}

	/** 402 AI_KEY_REQUIRED 时由军师面板调用：标记钥匙缺失，触发引导卡 */
	function markAiKeyMissing(): void {
		queryClient.setQueryData<UserProfile>(PROFILE_KEY, (old) =>
			old ? { ...old, aiKey: { configured: false, masked: null } } : old,
		);
	}

	/** 账号切换/登出时清空：由 App 的 resetAllViews 调用 */
	function reset(): void {
		queryClient.setQueryData<UserProfile>(PROFILE_KEY, undefined);
	}

	return { profile, avatarUrl, fetchProfile, updateProfile, setApiKey, removeApiKey, markAiKeyMissing, reset };
}
