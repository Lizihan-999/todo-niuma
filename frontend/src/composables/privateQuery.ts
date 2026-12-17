import { computed, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { queryClient } from '../lib/queryClient';
import { authEpoch, useAuth } from './useAuth';

const revisions = new Map<string, import('vue').Ref<number>>();

/** Data and mutations belong to the account and session that started them. */
export function usePrivateQuery<T>(name: string, fetcher: () => Promise<T>, empty: T) {
	const { user } = useAuth();
	const revision = revisions.get(name) ?? ref(0);
	revisions.set(name, revision);
	const key = computed(
		() => [name, user.value?.id ?? '', authEpoch.value, revision.value] as const,
	);
	type Scope = typeof key.value;
	const capture = (): Scope => [...key.value];
	const valid = (scope: Scope) => !!user.value && scope.every((v, i) => v === key.value[i]);
	const query = useQuery(
		{
			queryKey: key,
			queryFn: async ({ queryKey }) => ({
				scope: [...queryKey] as Scope,
				value: await fetcher(),
			}),
			enabled: false,
			staleTime: 0,
			gcTime: 0,
			retry: false,
		},
		queryClient,
	);
	const data = computed(() =>
		query.data.value && valid(query.data.value.scope) ? query.data.value.value : empty,
	);
	async function fetchData() {
		const scope = capture();
		if (!valid(scope)) return;
		const result = await query.refetch();
		if (valid(scope) && result.error) throw result.error;
	}
	function write(scope: Scope, value: T) {
		if (valid(scope)) queryClient.setQueryData(scope, { scope, value });
	}
	function reset() {
		const old = capture();
		revision.value += 1;
		void queryClient.cancelQueries({ queryKey: old });
		queryClient.removeQueries({ queryKey: old });
	}
	return { data, fetchData, capture, valid, write, reset, loading: query.isFetching };
}
