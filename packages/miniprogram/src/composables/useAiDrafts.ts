import { computed, ref } from 'vue';
import type { AiDraftTask, Priority, TaskCreateInput } from '@todo/shared';
import { taskApi } from '@todo/api-core';

export interface AiDraft extends AiDraftTask {
  key: number;
  checked: boolean;
}

const drafts = ref<AiDraft[]>([]);
const submitting = ref(false);
const reply = ref('');
const dropped = ref(0);
let nextKey = 1;
let generation = 0;

const DUE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function useAiDrafts() {
  function load(items: AiDraftTask[], newReply: string, newDropped: number): void {
    drafts.value = items.map((item) => ({
      key: nextKey++,
      title: item.title,
      description: item.description,
      priority: item.priority,
      dueDate: item.dueDate,
      checked: true,
    }));
    reply.value = newReply;
    dropped.value = newDropped;
  }

  function find(key: number): AiDraft | undefined {
    return drafts.value.find((d) => d.key === key);
  }

  function setTitle(key: number, title: string): void {
    const draft = find(key);
    if (draft) draft.title = title;
  }

  function setPriority(key: number, priority: Priority): void {
    const draft = find(key);
    if (draft) draft.priority = priority;
  }

  function setDueDate(key: number, dueDate: string): void {
    const draft = find(key);
    if (draft) draft.dueDate = dueDate || undefined;
  }

  function toggleChecked(key: number): void {
    const draft = find(key);
    if (draft) draft.checked = !draft.checked;
  }

  function remove(key: number): void {
    drafts.value = drafts.value.filter((d) => d.key !== key);
  }

  function clear(): void {
    generation += 1;
    drafts.value = [];
    reply.value = '';
    dropped.value = 0;
  }

  function stamp(): number {
    return generation;
  }

  function isCurrent(gen: number): boolean {
    return gen === generation;
  }

  const submittable = computed(() =>
    drafts.value.filter(
      (d) => d.checked && d.title.trim() !== '' && (d.dueDate === undefined || DUE_DATE_RE.test(d.dueDate)),
    ),
  );

  async function submitChecked(): Promise<number> {
    const batch = submittable.value;
    if (batch.length === 0) return 0;
    submitting.value = true;
    try {
      const tasks: TaskCreateInput[] = batch.map((d) => ({
        title: d.title.trim(),
        description: d.description,
        priority: d.priority,
        dueDate: d.dueDate,
      }));
      await taskApi.batch(tasks);
      clear();
      return tasks.length;
    } finally {
      submitting.value = false;
    }
  }

  return {
    drafts,
    reply,
    dropped,
    submitting,
    submittable,
    load,
    setTitle,
    setPriority,
    setDueDate,
    toggleChecked,
    remove,
    clear,
    stamp,
    isCurrent,
    submitChecked,
  };
}
