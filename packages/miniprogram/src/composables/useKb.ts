import { ref } from 'vue';
import { kbApi } from '@todo/api-core';
import type { KbCreateInput, KbItem } from '@todo/shared';

export function useKb() {
  const items = ref<KbItem[]>([]);
  const loading = ref(false);
  const error = ref('');

  async function fetch(q?: string): Promise<void> {
    loading.value = true;
    error.value = '';
    try {
      items.value = await kbApi.list(q);
    } catch (err) {
      error.value = err instanceof Error && err.message ? err.message : '知识库拉取翻车';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function create(input: KbCreateInput): Promise<KbItem> {
    const item = await kbApi.create(input);
    items.value = [item, ...items.value];
    return item;
  }

  async function createBatch(inputs: KbCreateInput[]): Promise<{ items: KbItem[]; deduped: number }> {
    const result = await kbApi.createBatch(inputs);
    items.value = [...result.items, ...items.value];
    return result;
  }

  async function remove(id: string): Promise<void> {
    await kbApi.remove(id);
    items.value = items.value.filter((i) => i.id !== id);
  }

  function reset(): void {
    items.value = [];
    loading.value = false;
    error.value = '';
  }

  return { items, loading, error, fetch, create, createBatch, remove, reset };
}
