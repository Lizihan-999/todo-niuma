import { computed, ref } from 'vue';
import type { AiKeyInfo, ProfilePatch, UserProfile } from '@todo/shared';
import { profileApi } from '@todo/api-core';
import { getBaseUrl } from '@/api/adapter';
import { useAuth } from './useAuth';

const profile = ref<UserProfile | null>(null);
const avatarVersion = ref(0);
let inFlightFetch: Promise<void> | null = null;

export function useProfile() {
  const { user } = useAuth();
  const avatarUrl = computed(() =>
    profile.value?.hasAvatar
      ? `${getBaseUrl()}/api/profile/avatar?u=${encodeURIComponent(user.value?.id ?? '')}&t=${avatarVersion.value}`
      : '',
  );

  async function fetchProfile(): Promise<void> {
    if (inFlightFetch) return inFlightFetch;
    inFlightFetch = profileApi
      .get()
      .then((res) => {
        profile.value = res;
      })
      .finally(() => {
        inFlightFetch = null;
      });
    return inFlightFetch;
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
    avatarVersion.value += 1;
    inFlightFetch = null;
  }

  return { profile, avatarUrl, fetchProfile, updateProfile, setApiKey, removeApiKey, markAiKeyMissing, reset };
}
