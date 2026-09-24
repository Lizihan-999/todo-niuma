import { computed, ref } from 'vue';
import type { AiKeyInfo, ProfilePatch, UserProfile } from '@todo/shared';
import { profileApi } from '@todo/api-core';
import { getBaseUrl } from '@/api/adapter';

const profile = ref<UserProfile | null>(null);
const avatarVersion = ref(0);

export function useProfile() {
  const avatarUrl = computed(() =>
    profile.value?.hasAvatar ? `${getBaseUrl()}/api/profile/avatar?t=${avatarVersion.value}` : '',
  );

  async function fetchProfile(): Promise<void> {
    profile.value = await profileApi.get();
  }

  async function updateProfile(patch: ProfilePatch): Promise<UserProfile> {
    profile.value = await profileApi.update(patch);
    if ('avatar' in patch) {
      avatarVersion.value += 1;
    }
    return profile.value;
  }

  async function setApiKey(key: string): Promise<AiKeyInfo> {
    const keyInfo = await profileApi.setApiKey(key);
    if (profile.value) profile.value.aiKey = keyInfo;
    return keyInfo;
  }

  async function removeApiKey(): Promise<void> {
    await profileApi.deleteApiKey();
    if (profile.value) profile.value.aiKey = { configured: false, masked: null };
  }

  function markAiKeyMissing(): void {
    if (profile.value) profile.value.aiKey = { configured: false, masked: null };
  }

  function reset(): void {
    profile.value = null;
  }

  return { profile, avatarUrl, fetchProfile, updateProfile, setApiKey, removeApiKey, markAiKeyMissing, reset };
}
