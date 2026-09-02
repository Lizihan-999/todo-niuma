import type { KbItem } from '@todo/shared';

/**
 * C10-4：知识库徽章派生（可测性重构，从 KbPanel.vue 抽出为纯函数）。
 * 规则：
 * - item.source !== 'note' → 完全走旧 sourceMeta[item.source]（零回归）
 * - item.source === 'note' 且 sourceRef 非空 → 取小写扩展名映射到对应徽章
 * - 无扩展名或 sourceRef 为空 → 回落 sourceMeta['note']
 */

export interface BadgeInfo {
	label: string;
	cls: string;
}

/** 既有 source 徽章映射（与 KbPanel 内部 sourceMeta 同步） */
const sourceMeta: Record<string, BadgeInfo> = {
	note: { label: '手写笔记 📝', cls: 'kb-src--note' },
	pdf: { label: 'PDF 导入 📄', cls: 'kb-src--pdf' },
	task: { label: '任务沉淀 ✅', cls: 'kb-src--task' },
	image: { label: '识图入库 🖼️', cls: 'kb-src--image' },
};

/** 扩展名 → 徽章映射表 */
const EXT_BADGES: Record<string, BadgeInfo> = {
	txt: { label: 'TXT 📄', cls: 'kb-src--txt' },
	md: { label: 'Markdown 📝', cls: 'kb-src--md' },
	markdown: { label: 'Markdown 📝', cls: 'kb-src--md' },
	html: { label: 'HTML 🌐', cls: 'kb-src--html' },
	htm: { label: 'HTML 🌐', cls: 'kb-src--html' },
	docx: { label: 'DOCX 📘', cls: 'kb-src--docx' },
	js: { label: 'JS 📜', cls: 'kb-src--code' },
	mjs: { label: 'JS 📜', cls: 'kb-src--code' },
	cjs: { label: 'JS 📜', cls: 'kb-src--code' },
	ts: { label: 'TS 📜', cls: 'kb-src--code' },
	tsx: { label: 'TSX 📜', cls: 'kb-src--code' },
	jsx: { label: 'JSX 📜', cls: 'kb-src--code' },
	vue: { label: 'Vue 💚', cls: 'kb-src--code' },
	py: { label: 'Python 🐍', cls: 'kb-src--code' },
	go: { label: 'Go 🐹', cls: 'kb-src--code' },
	rs: { label: 'Rust 🦀', cls: 'kb-src--code' },
	java: { label: 'Java ☕', cls: 'kb-src--code' },
	c: { label: 'C 🔧', cls: 'kb-src--code' },
	h: { label: 'C/C++ Header 🔧', cls: 'kb-src--code' },
	cpp: { label: 'C++ 🔧', cls: 'kb-src--code' },
	cs: { label: 'C# 🎯', cls: 'kb-src--code' },
	rb: { label: 'Ruby 💎', cls: 'kb-src--code' },
	php: { label: 'PHP 🐘', cls: 'kb-src--code' },
	sh: { label: 'Shell 🐚', cls: 'kb-src--code' },
	sql: { label: 'SQL 🗃️', cls: 'kb-src--code' },
	json: { label: 'JSON 📋', cls: 'kb-src--code' },
	yaml: { label: 'YAML 📋', cls: 'kb-src--code' },
	yml: { label: 'YAML 📋', cls: 'kb-src--code' },
	toml: { label: 'TOML 📋', cls: 'kb-src--code' },
	css: { label: 'CSS 🎨', cls: 'kb-src--code' },
	scss: { label: 'SCSS 🎨', cls: 'kb-src--code' },
};

/** 根据 KbItem 派生徽章（可测试纯函数） */
export function badgeOf(item: KbItem): BadgeInfo {
	// 非 note 源：完全走旧映射（零回归）
	if (item.source !== 'note') {
		return sourceMeta[item.source] ?? sourceMeta['note'];
	}
	// note 源 + sourceRef 非空：按扩展名派生
	const ref = item.sourceRef;
	if (ref && ref.includes('.')) {
		const ext = ref.split('.').pop()!.toLowerCase();
		const badge = EXT_BADGES[ext];
		if (badge) return badge;
	}
	// 回落既有 note 徽章
	return sourceMeta['note'];
}
