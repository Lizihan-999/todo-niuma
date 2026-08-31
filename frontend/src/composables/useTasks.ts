import { computed, ref } from 'vue';

import type { SortOrder, Task, TaskCreateInput, TaskSortKey, TaskUpdateInput } from '@todo/shared';

import { isUnauthorizedError, taskApi } from '@/api/client';

export interface TaskFilterState {
	tagId?: string;
	completed?: boolean;
}

/** 本地 'YYYY-MM-DD'（按浏览器时区），与 dueDate 格式一致可直接比较 */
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

	// 拉取序号：最新一次拉取/重置自增，晚到的旧响应（含切换账号场景）一律丢弃
	let fetchSeq = 0;

	// AI 军师排班：生效时 displayTasks 按其重排；任何拉取/排序切换/重置即清空还原
	const aiRanking = ref<string[] | null>(null);

	/**
	 * 渲染层排序：
	 * - 军师排班生效时按 AI 排名重排（未知任务沉底，同序保持原相对顺序），
	 *   逾期置顶规则让位于 AI 排名；
	 * - 否则逾期任务置顶，其余保持服务端排序（不改后端）
	 */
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

	/** 军师排班生效中：面板展示“切排序即还原”提示用 */
	const aiRankingActive = computed(() => aiRanking.value !== null);

	/** 照此执行：套用 AI 排名；空数组视为清除 */
	function applyAiRanking(ids: string[]): void {
		aiRanking.value = ids.length > 0 ? [...ids] : null;
	}

	const overdueCount = computed(() => tasks.value.filter(isOverdueTask).length);

	async function fetchTasks(nextFilter?: TaskFilterState): Promise<void> {
		if (nextFilter) filter.value = { ...nextFilter };
		const seq = ++fetchSeq;
		// 任何新拉取都还原排序：数据变了，旧排名不再可信（切排序/筛选即还原同理）
		aiRanking.value = null;
		loading.value = true;
		error.value = '';
		try {
			const list = await taskApi.list({
				...filter.value,
				sortBy: sortBy.value,
				order: order.value,
			});
			// 竞态守卫：等待期间发生过重置/更新的拉取（如切换账号），旧响应不得写入
			if (seq !== fetchSeq) return;
			tasks.value = list;
		} catch (err) {
			if (seq !== fetchSeq) return;
			error.value = messageOf(err);
			// 登录失效（401）不在原地吞掉：上抛给外层回登录态
			if (isUnauthorizedError(err)) throw err;
		} finally {
			if (seq === fetchSeq) loading.value = false;
		}
	}

	/**
	 * 清空全部状态回初始：认证切换（登录/注册/登出/401 失效）时调用，
	 * 避免上一账号的任务残影；同时让在途拉取的响应作废。
	 */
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

	/** 排序控件变更：带 query 重新拉取（服务端排序），同时清除军师排班 */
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
			// 重新拉取以应用服务端排序/筛选
			await fetchTasks();
			return created;
		} catch (err) {
			error.value = messageOf(err);
			throw err;
		}
	}

	/** 乐观更新：本地先改，请求失败回滚快照并暴露错误提示 */
	async function updateTask(id: string, patch: TaskUpdateInput): Promise<Task> {
		const snapshot = tasks.value.map((t) => ({ ...t }));
		// patch 的 dueDate 允许 null（用于清除），合并结果对渲染无影响，断言回 Task 形态
		tasks.value = tasks.value.map((t) => (t.id === id ? ({ ...t, ...patch } as Task) : t));
		error.value = '';
		try {
			const updated = await taskApi.update(id, patch);
			// 竞态守卫：响应晚到且期间已重置（切换账号）则不回写
			if (tasks.value.some((t) => t.id === id)) {
				tasks.value = tasks.value.map((t) => (t.id === id ? updated : t));
			}
			return updated;
		} catch (err) {
			// 重置后不回滚旧账号快照
			if (tasks.value.some((t) => t.id === id)) tasks.value = snapshot;
			error.value = messageOf(err);
			throw err;
		}
	}

	async function toggleComplete(task: Task): Promise<Task> {
		return updateTask(task.id, { completed: !task.completed });
	}

	/** 乐观删除：本地先移除，请求失败回滚 */
	async function removeTask(id: string): Promise<void> {
		const snapshot = tasks.value;
		tasks.value = tasks.value.filter((t) => t.id !== id);
		error.value = '';
		try {
			await taskApi.remove(id);
		} catch (err) {
			// 重置后不回滚旧账号快照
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
