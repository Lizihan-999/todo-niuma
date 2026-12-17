/** Execute adjacent reads concurrently while keeping writes in model-call order. */
export async function executeWithEffectPolicy<T, R>(
	items: readonly T[],
	effectOf: (item: T) => 'read' | 'write',
	run: (item: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = [];
	let reads: T[] = [];
	const flushReads = async (): Promise<void> => {
		if (reads.length === 0) return;
		results.push(...(await Promise.all(reads.map(run))));
		reads = [];
	};
	for (const item of items) {
		if (effectOf(item) === 'read') {
			reads.push(item);
			continue;
		}
		await flushReads();
		results.push(await run(item));
	}
	await flushReads();
	return results;
}
