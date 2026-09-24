import type { Tag } from '@todo/shared';

const PALETTE = ['#ffd700', '#ff6ec7', '#2979ff', '#00e676', '#ff3b3b'];

/** 标签圆点配色：优先用后端 color，否则按名称哈希取孟菲斯色板 */
export function tagColorOf(tag: Tag): string {
  if (tag.color) return tag.color;
  let hash = 0;
  for (const ch of tag.name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[hash % PALETTE.length];
}
