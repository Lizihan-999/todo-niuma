/**
 * C10-3：码点边界安全截断。
 * 按 Unicode 码点迭代（for...of），保证截断边界永远落在完整字符上。
 */
export function safeSlice(s: string, max: number): string {
  if (max <= 0) return '';
  if (s.length <= max) return s;
  let result = '';
  let count = 0;
  for (const cp of s) {
    if (count >= max) break;
    result += cp;
    count += 1;
  }
  return result;
}
