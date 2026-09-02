/**
 * SQL LIKE / ILIKE 通配转义助手（四期收尾修复轮 C4）。
 * 用户输入里的 \ % _ 是 LIKE 的元字符，直接拼进 %...% 模式会让「查 _ 字面」变成
 * 「查任意单字符」，既改变匹配语义又可能被用来撑大结果集。统一在此转义，
 * 并配合 SQL 侧 ESCAPE '\' 使用（JS 模板里写 ESCAPE '\\' 才落到 SQL 的 ESCAPE '\'）。
 */

/** LIKE 转义符：反斜杠（与 SQL 侧 ESCAPE '\' 对应） */
const LIKE_ESCAPE = '\\';

/** 转义 LIKE 特殊字符（\ % _），返回可安全嵌入 %...% 模式的片段 */
export function escapeLike(input: string): string {
	return input.replace(/[\\%_]/g, (ch) => `${LIKE_ESCAPE}${ch}`);
}

/** 组装「包含」匹配模式：%escaped%（调用方 SQL 侧需带 ESCAPE '\'） */
export function likePattern(input: string): string {
	return `%${escapeLike(input)}%`;
}
