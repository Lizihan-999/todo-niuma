import { ref } from 'vue';

import type { Tag, TagCreateInput, TagUpdateInput } from '@todo/shared';

import { tagApi } from '@/api/client';

function messageOf(err: unknown): string {
	return err instanceof Error && err.message ? err.message : '标签操作翻车了';
}

export function useTags() {
	const tags = ref<Tag[]>([]);
	const loading = ref(false);
	const error = ref('');
	/** 当前筛选标签 */
	const activeTagId = ref<string | undefined>(undefined);

	// 拉取序号：最新一次拉取/重置自增，晚到的旧响应（含切换账号场景）一律丢弃
	let fetchSeq = 0;

	async function fetchTags(): Promise<void> {
		const seq = ++fetchSeq;
		loading.value = true;
		error.value = '';
		try {
			const list = await tagApi.list();
			// 竞态守卫：等待期间发生过重置/更新的拉取（如切换账号），旧响应不得写入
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

	/**
	 * 清空全部状态回初始：认证切换（登录/注册/登出/401 失效）时调用，
	 * 避免上一账号的标签残影；同时让在途拉取的响应作废。
	 */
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
			// 竞态守卫：响应晚到且期间已重置（切换账号）则不回写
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
