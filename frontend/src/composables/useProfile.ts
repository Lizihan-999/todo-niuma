import { computed, ref } from 'vue';
import type { AiKeyInfo, ProfilePatch, UserProfile } from '@todo/shared';
import { profileApi } from '@/api/client';
import { usePrivateQuery } from './privateQuery';
import { authEpoch, useAuth } from './useAuth';

const avatarVersion = ref(0);
export function useProfile() {
	const state = usePrivateQuery<UserProfile | null>('profile', () => profileApi.get(), null);
	const { user } = useAuth();
	const profile = state.data;
	const avatarUrl = computed(() =>
		profile.value?.hasAvatar
			? `/api/profile/avatar?account=${encodeURIComponent(user.value?.id ?? '')}&epoch=${authEpoch.value}&t=${avatarVersion.value}`
			: '',
	);
	async function updateProfile(patch: ProfilePatch): Promise<UserProfile> {
		const scope = state.capture();
		const updated = await profileApi.update(patch);
		if (state.valid(scope)) {
			state.write(scope, updated);
			if ('avatar' in patch) avatarVersion.value += 1;
		}
		return updated;
	}
	async function setApiKey(key: string): Promise<AiKeyInfo> {
		const scope = state.capture();
		const info = await profileApi.setApiKey(key);
		if (state.valid(scope) && profile.value)
			state.write(scope, { ...profile.value, aiKey: info });
		return info;
	}
	async function removeApiKey(): Promise<void> {
		const scope = state.capture();
		await profileApi.deleteApiKey();
		if (state.valid(scope)) markAiKeyMissing();
	}
	function markAiKeyMissing() {
		if (profile.value)
			state.write(state.capture(), {
				...profile.value,
				aiKey: { configured: false, masked: null },
			});
	}
	function reset() {
		state.reset();
		avatarVersion.value += 1;
	}
	return {
		profile,
		avatarUrl,
		fetchProfile: state.fetchData,
		updateProfile,
		setApiKey,
		removeApiKey,
		markAiKeyMissing,
		reset,
	};
}
