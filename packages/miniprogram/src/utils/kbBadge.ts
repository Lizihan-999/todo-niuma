import type { KbItem } from '@todo/shared';

export interface BadgeInfo {
  label: string;
  cls: string;
}

const sourceMeta: Record<string, BadgeInfo> = {
  note: { label: '手写笔记 📝', cls: 'kb-src--note' },
  pdf: { label: 'PDF 导入 📄', cls: 'kb-src--pdf' },
  task: { label: '任务沉淀 ✅', cls: 'kb-src--task' },
  image: { label: '识图入库 🖼️', cls: 'kb-src--image' },
};

const EXT_BADGES: Record<string, BadgeInfo> = {
  txt: { label: 'TXT 📄', cls: 'kb-src--txt' },
  md: { label: 'Markdown 📝', cls: 'kb-src--md' },
  markdown: { label: 'Markdown 📝', cls: 'kb-src--md' },
  html: { label: 'HTML 🌐', cls: 'kb-src--html' },
  htm: { label: 'HTML 🌐', cls: 'kb-src--html' },
  docx: { label: 'DOCX 📘', cls: 'kb-src--docx' },
  js: { label: 'JS 📜', cls: 'kb-src--code' },
  ts: { label: 'TS 📜', cls: 'kb-src--code' },
  vue: { label: 'Vue 💚', cls: 'kb-src--code' },
  py: { label: 'Python 🐍', cls: 'kb-src--code' },
  json: { label: 'JSON 📋', cls: 'kb-src--code' },
  yaml: { label: 'YAML 📋', cls: 'kb-src--code' },
  yml: { label: 'YAML 📋', cls: 'kb-src--code' },
  css: { label: 'CSS 🎨', cls: 'kb-src--code' },
};

export function badgeOf(item: KbItem): BadgeInfo {
  if (item.source !== 'note') {
    return sourceMeta[item.source] ?? sourceMeta['note'];
  }
  const ref = item.sourceRef;
  if (ref && ref.includes('.')) {
    const ext = ref.split('.').pop()!.toLowerCase();
    const badge = EXT_BADGES[ext];
    if (badge) return badge;
  }
  return sourceMeta['note'];
}
