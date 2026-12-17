/** Synchronous reservation keeps concurrent async tool calls within one run's write limit. */
export class WriteBudget {
	used = 0;

	constructor(readonly max: number) {}

	tryReserve(): boolean {
		if (this.used >= this.max) return false;
		this.used += 1;
		return true;
	}

	release(): void {
		if (this.used <= 0) throw new Error('write budget reservation missing');
		this.used -= 1;
	}
}
