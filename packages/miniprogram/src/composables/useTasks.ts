import { computed, ref } from 'vue';
import type { SortOrder, Task, TaskCreateInput, TaskSortKey, TaskUpdateInput } from '@todo/shared';
import { isUnauthorizedError, taskApi } from '@todo/api-core';

export interface TaskFilterState {
  tagId?: string;
  completed?: boolean;
}

/** 本地 'YYYY-MM-DD' */
export function todayStr(): string {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/** 逾期 = 有截止日期 且 早于今天 且 未完成 */
export function isOverdueTask(task: Task): boolean {
  return !task.completed && !!task.dueDate && task.dueDate < todayStr();
}

function messageOf(err: unknown): string {
  return err instanceof Error && err.message ? err.message : '出错了，牛马叹气';
}

export function useTasks() {
  const tasks = ref<Task[]>([]);
  const loading = ref(false);
  const error = ref('');
  const sortBy = ref<TaskSortKey>('createdAt');
  const order = ref<SortOrder>('desc');
  const filter = ref<TaskFilterState>({});

  let fetchSeq = 0;
  const aiRanking = ref<string[] | null>(null);

  const displayTasks = computed(() => {
    const arr = [...tasks.value];
    const ranking = aiRanking.value;
    if (ranking) {
      const rankIndex = new Map(ranking.map((id, i) => [id, i]));
      arr.sort(
        (a, b) => (rankIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rankIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER),
      );
      return arr;
    }
    arr.sort((a, b) => Number(isOverdueTask(b)) - Number(isOverdueTask(a)));
    return arr;
  });

  const aiRankingActive = computed(() => aiRanking.value !== null);

  function applyAiRanking(ids: string[]): void {
    aiRanking.value = ids.length > 0 ? [...ids] : null;
  }

  const overdueCount = computed(() => tasks.value.filter(isOverdueTask).length);

  async function fetchTasks(nextFilter?: TaskFilterState): Promise<void> {
    if (nextFilter) filter.value = { ...nextFilter };
    const seq = ++fetchSeq;
    aiRanking.value = null;
    loading.value = true;
    error.value = '';
    try {
      const list = await taskApi.list({
        ...filter.value,
        sortBy: sortBy.value,
        order: order.value,
      });
      if (seq !== fetchSeq) return;
      tasks.value = list;
    } catch (err) {
      if (seq !== fetchSeq) return;
      error.value = messageOf(err);
      if (isUnauthorizedError(err)) throw err;
    } finally {
      if (seq === fetchSeq) loading.value = false;
    }
  }

  function reset(): void {
    fetchSeq += 1;
    aiRanking.value = null;
    tasks.value = [];
    loading.value = false;
    error.value = '';
    sortBy.value = 'createdAt';
    order.value = 'desc';
    filter.value = {};
  }

  async function setSort(key: TaskSortKey, dir?: SortOrder): Promise<void> {
    aiRanking.value = null;
    sortBy.value = key;
    if (dir) order.value = dir;
    await fetchTasks();
  }

  async function toggleOrder(): Promise<void> {
    order.value = order.value === 'asc' ? 'desc' : 'asc';
    await fetchTasks();
  }

  async function createTask(input: TaskCreateInput): Promise<Task> {
    error.value = '';
    try {
      const created = await taskApi.create(input);
      await fetchTasks();
      return created;
    } catch (err) {
      error.value = messageOf(err);
      throw err;
    }
  }

  async function updateTask(id: string, patch: TaskUpdateInput): Promise<Task> {
    const snapshot = tasks.value.map((t) => ({ ...t }));
    tasks.value = tasks.value.map((t) => (t.id === id ? ({ ...t, ...patch } as Task) : t));
    error.value = '';
    try {
      const updated = await taskApi.update(id, patch);
      if (tasks.value.some((t) => t.id === id)) {
        tasks.value = tasks.value.map((t) => (t.id === id ? updated : t));
      }
      return updated;
    } catch (err) {
      if (tasks.value.some((t) => t.id === id)) tasks.value = snapshot;
      error.value = messageOf(err);
      throw err;
    }
  }

  async function toggleComplete(task: Task): Promise<Task> {
    return updateTask(task.id, { completed: !task.completed });
  }

  async function removeTask(id: string): Promise<void> {
    const snapshot = tasks.value;
    tasks.value = tasks.value.filter((t) => t.id !== id);
    error.value = '';
    try {
      await taskApi.remove(id);
    } catch (err) {
      if (snapshot.some((t) => t.id === id)) tasks.value = snapshot;
      error.value = messageOf(err);
      throw err;
    }
  }

  return {
    tasks,
    displayTasks,
    loading,
    error,
    sortBy,
    order,
    filter,
    overdueCount,
    aiRankingActive,
    fetchTasks,
    setSort,
    toggleOrder,
    createTask,
    updateTask,
    toggleComplete,
    removeTask,
    reset,
    applyAiRanking,
  };
}
