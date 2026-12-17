import { ref } from 'vue';
import type { Tag, TagCreateInput, TagUpdateInput } from '@todo/shared';
import { tagApi } from '@/api/client';
import { usePrivateQuery } from './privateQuery';

export function useTags() {
	const state = usePrivateQuery<Tag[]>('tags', () => tagApi.list(), []);
	const error = ref('');
	const activeTagId = ref<string | undefined>(undefined);
	async function execute<T>(work: () => Promise<T>, apply?: (value: T) => void): Promise<T> {
		const scope = state.capture();
		error.value = '';
		try {
			const result = await work();
			if (state.valid(scope)) apply?.(result);
			return result;
		} catch (err) {
			if (state.valid(scope))
				error.value = err instanceof Error ? err.message : '标签操作失败';
			throw err;
		}
	}
	async function fetchTags() {
		await execute(state.fetchData);
	}
	async function createTag(input: TagCreateInput) {
		return execute(
			() => tagApi.create(input),
			(created) => state.write(state.capture(), [...state.data.value, created]),
		);
	}
	async function updateTag(id: string, patch: TagUpdateInput) {
		return execute(
			() => tagApi.update(id, patch),
			(updated) =>
				state.write(
					state.capture(),
					state.data.value.map((t) => (t.id === id ? updated : t)),
				),
		);
	}
	async function removeTag(id: string) {
		await execute(
			() => tagApi.remove(id),
			() => {
				state.write(
					state.capture(),
					state.data.value.filter((t) => t.id !== id),
				);
				if (activeTagId.value === id) activeTagId.value = undefined;
			},
		);
	}
	function reset() {
		state.reset();
		error.value = '';
		activeTagId.value = undefined;
	}
	function setActiveTag(id: string | undefined) {
		activeTagId.value = activeTagId.value === id ? undefined : id;
	}
	return {
		tags: state.data,
		loading: state.loading,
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
