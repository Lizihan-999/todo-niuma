import { ref } from 'vue';
import type { Tag, TagCreateInput, TagUpdateInput } from '@todo/shared';
import { tagApi } from '@todo/api-core';

function messageOf(err: unknown): string {
  return err instanceof Error && err.message ? err.message : '标签操作翻车了';
}

export function useTags() {
  const tags = ref<Tag[]>([]);
  const loading = ref(false);
  const error = ref('');
  const activeTagId = ref<string | undefined>(undefined);

  let fetchSeq = 0;

  async function fetchTags(): Promise<void> {
    const seq = ++fetchSeq;
    loading.value = true;
    error.value = '';
    try {
      const list = await tagApi.list();
      if (seq !== fetchSeq) return;
      tags.value = list;
    } catch (err) {
      if (seq !== fetchSeq) return;
      error.value = messageOf(err);
      throw err;
    } finally {
      if (seq === fetchSeq) loading.value = false;
    }
  }

  function reset(): void {
    fetchSeq += 1;
    tags.value = [];
    loading.value = false;
    error.value = '';
    activeTagId.value = undefined;
  }

  async function createTag(input: TagCreateInput): Promise<Tag> {
    error.value = '';
    try {
      const created = await tagApi.create(input);
      tags.value = [...tags.value, created];
      return created;
    } catch (err) {
      error.value = messageOf(err);
      throw err;
    }
  }

  async function updateTag(id: string, patch: TagUpdateInput): Promise<Tag> {
    error.value = '';
    try {
      const updated = await tagApi.update(id, patch);
      if (tags.value.some((t) => t.id === id)) {
        tags.value = tags.value.map((t) => (t.id === id ? updated : t));
      }
      return updated;
    } catch (err) {
      error.value = messageOf(err);
      throw err;
    }
  }

  async function removeTag(id: string): Promise<void> {
    error.value = '';
    try {
      await tagApi.remove(id);
      if (activeTagId.value === id) activeTagId.value = undefined;
      tags.value = tags.value.filter((t) => t.id !== id);
    } catch (err) {
      error.value = messageOf(err);
      throw err;
    }
  }

  function setActiveTag(id: string | undefined): void {
    activeTagId.value = activeTagId.value === id ? undefined : id;
  }

  return {
    tags,
    loading,
    error,
    activeTagId,
    fetchTags,
    createTag,
    updateTag,
    removeTag,
    setActiveTag,
    reset,
  };
}
