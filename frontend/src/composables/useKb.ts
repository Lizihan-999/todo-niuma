import { ref } from 'vue';

import { kbApi } from '@/api/client';

import type { KbCreateInput, KbItem } from '@todo/shared';

/**
 * 知识库面板数据源：组件级状态（面板 v-if 挂载，每次打开重新拉取，无需模块级单例）。
 * 401 不在这里吞：ApiError 照常抛出，由调用方用 isUnauthorizedError 决定回登录态。
 */
export function useKb() {
	const items = ref<KbItem[]>([]);
	const loading = ref(false);
	const error = ref('');

	/** 拉列表；带 q 走语义检索（后端失败降级关键词）。失败置 error 并继续抛出供上层分流 */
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

	/** 单条创建：成功后乐观插到列表最前（后端按时间倒序展示） */
	async function create(input: KbCreateInput): Promise<KbItem> {
		const item = await kbApi.create(input);
		items.value = [item, ...items.value];
		return item;
	}

	/** 批量创建（PDF 切块专用，≤20 条）：落库条目前置合并进列表 */
	async function createBatch(
		inputs: KbCreateInput[],
	): Promise<{ items: KbItem[]; deduped: number }> {
		const result = await kbApi.createBatch(inputs);
		items.value = [...result.items, ...items.value];
		return result;
	}

	async function remove(id: string): Promise<void> {
		await kbApi.remove(id);
		items.value = items.value.filter((i) => i.id !== id);
	}

	/** 账号切换/登出时清空：由外层在 resetAllViews 语义下调用（面板已随 showKb=false 卸载） */
	function reset(): void {
		items.value = [];
		loading.value = false;
		error.value = '';
	}

	return { items, loading, error, fetch, create, createBatch, remove, reset };
}
