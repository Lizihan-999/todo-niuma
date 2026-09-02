/**
 * 代际守卫（修复轮 C8 / H1·M6 共享抽象）：
 * 模块级单例 composable 用「代际号」作废在途异步回调，杜绝跨账号数据残留。
 * 逐字提取自 useChat 的本地实现（与 useAiDrafts 同款模式），语义不变：
 * - stamp() 在 await 前取当前代际号；
 * - isCurrent(gen) 在 await 返回后校验，false = 期间发生过 bump，结果必须丢弃；
 * - bump() 推进代际（账号切换/登出/取消在途请求时调用），使所有旧 gen 一次性作废。
 */
export function createGeneration(): {
	stamp(): number;
	isCurrent(gen: number): boolean;
	bump(): void;
} {
	let generation = 0;

	function stamp(): number {
		return generation;
	}

	function isCurrent(gen: number): boolean {
		return gen === generation;
	}

	function bump(): void {
		generation += 1;
	}

	return { stamp, isCurrent, bump };
}
