/**
 * 功能开关逃生门（四期收尾修复轮 C4）。
 * 统一读 process.env[name] === 'off'，收敛此前散落在 8 处的字面量比较，
 * 避免拼写漂移；语义逐字不变（'off' 即关闭该能力，走静默降级）。
 */

/** 该开关是否被显式关到 'off'（未设置或其它值都视为开启） */
export function flagOff(name: string): boolean {
	return process.env[name] === 'off';
}
