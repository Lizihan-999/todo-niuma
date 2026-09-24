/**
 * 代际守卫：模块级单例 composable 用「代际号」作废在途异步回调，杜绝跨账号数据残留。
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
