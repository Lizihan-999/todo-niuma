/**
 * C10-3：码点边界安全截断。
 *
 * 为什么不能用 String.prototype.slice()：
 * JavaScript 字符串内部按 UTF-16 code unit 存储，而 emoji、生僻汉字等字符占 2 个 code unit（代理对）。
 * 如果 slice() 的截断点正好落在代理对中间，会产生孤立代理项（lone surrogate），
 * 导致 JSON.stringify 产出非法序列 → 后端 400 或落库乱码。
 *
 * 本函数按 Unicode 码点迭代（for...of），保证截断边界永远落在完整字符上。
 * 严格限定在前端输入保全路径使用，绝不用于后端 fetchRelevantContext 输出截断（该路径要求逐字节不变）。
 */

/**
 * 按码点边界截断字符串。
 * @param s 原始字符串
 * @param max 最大码点数（注意是码点而非 UTF-16 code unit）
 * @returns 截断后的字符串（绝不含孤立代理项）
 */
export function safeSlice(s: string, max: number): string {
	if (max <= 0) return '';
	if (s.length <= max) return s; // 快速路径：UTF-16 length <= max 则码点数也一定 <= max
	let result = '';
	let count = 0;
	for (const cp of s) {
		if (count >= max) break;
		result += cp;
		count += 1;
	}
	return result;
}
