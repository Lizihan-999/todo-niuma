import { computed, ref } from 'vue';

import { useMutation, useQuery } from '@tanstack/vue-query';

import type { Tag, TagCreateInput, TagUpdateInput } from '@todo/shared';

import { tagApi } from '@/api/client';
import { queryClient } from '@/lib/queryClient';

const TAGS_KEY = ['tags'] as const;

function messageOf(err: unknown): string {
	return err instanceof Error && err.message ? err.message : '标签操作翻车了';
}

export function useTags() {
	// --- Query：标签列表（手动触发，与原 fetchTags() 语义一致） ---
	const { data, isFetching, refetch } = useQuery(
		{
			queryKey: TAGS_KEY,
			queryFn: () => tagApi.list(),
			enabled: false,
			staleTime: 0,
			gcTime: 0,
			retry: false,
		},
		queryClient,
	);

	/** 对外暴露的标签列表：与原版 Ref<Tag[]> 类型一致 */
	const tags = computed((): Tag[] => data.value ?? []);
	/** 加载态：映射自 Vue Query 的 isFetching */
	const loading = computed((): boolean => isFetching.value);
	const error = ref('');
	/** 当前筛选标签 */
	const activeTagId = ref<string | undefined>(undefined);

	// 拉取序号：最新一次拉取/重置自增，晚到的旧响应（含切换账号场景）一律丢弃
	let fetchSeq = 0;

	async function fetchTags(): Promise<void> {
		const seq = ++fetchSeq;
		error.value = '';
		try {
			const result = await refetch();
			// 竞态守卫：等待期间发生过重置/更新的拉取（如切换账号），旧响应不得写入
			if (seq !== fetchSeq) return;
			if (result.error) throw result.error;
		} catch (err) {
			if (seq !== fetchSeq) return;
			error.value = messageOf(err);
			throw err;
		}
	}

	/**
	 * 清空全部状态回初始：认证切换（登录/注册/登出/401 失效）时调用，
	 * 避免上一账号的标签残影；同时让在途拉取的响应作废。
	 */
	function reset(): void {
		fetchSeq += 1;
		// 取消在途拉取，防止旧账号数据回写缓存
		void queryClient.cancelQueries({ queryKey: TAGS_KEY });
		// 清空缓存数据
		queryClient.setQueryData<Tag[]>(TAGS_KEY, undefined);
		error.value = '';
		activeTagId.value = undefined;
	}

	// --- Mutations ---

	const createMutation = useMutation(
		{
			mutationFn: (input: TagCreateInput) => tagApi.create(input),
			onSuccess: (created) => {
				queryClient.setQueryData<Tag[]>(TAGS_KEY, (old) => [...(old ?? []), created]);
			},
		},
		queryClient,
	);

	async function createTag(input: TagCreateInput): Promise<Tag> {
		error.value = '';
		try {
			return await createMutation.mutateAsync(input);
		} catch (err) {
			error.value = messageOf(err);
			throw err;
		}
	}

	const updateMutation = useMutation(
		{
			mutationFn: ({ id, patch }: { id: string; patch: TagUpdateInput }) => tagApi.update(id, patch),
			onSuccess: (updated) => {
				queryClient.setQueryData<Tag[]>(TAGS_KEY, (old) => {
					if (!old) return old;
					// 竞态守卫：响应晚到且期间已重置（切换账号）则不回写
					if (old.some((t) => t.id === updated.id)) {
						return old.map((t) => (t.id === updated.id ? updated : t));
					}
					return old;
				});
			},
		},
		queryClient,
	);

	async function updateTag(id: string, patch: TagUpdateInput): Promise<Tag> {
		error.value = '';
		try {
			return await updateMutation.mutateAsync({ id, patch });
		} catch (err) {
			error.value = messageOf(err);
			throw err;
		}
	}

	const removeMutation = useMutation(
		{
			mutationFn: (id: string) => tagApi.remove(id),
			onSuccess: (_data, id) => {
				if (activeTagId.value === id) activeTagId.value = undefined;
				queryClient.setQueryData<Tag[]>(TAGS_KEY, (old) =>
					old ? old.filter((t) => t.id !== id) : old,
				);
			},
		},
		queryClient,
	);

	async function removeTag(id: string): Promise<void> {
		error.value = '';
		try {
			await removeMutation.mutateAsync(id);
		} catch (err) {
			error.value = messageOf(err);
			throw err;
		}
	}

	/** 点选筛选：再点一次取消筛选 */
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
