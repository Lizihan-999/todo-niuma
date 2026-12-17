/**
 * 四期阶段 5：HTML 文档提取（纯前端，零依赖，永不上传二进制）
 * - 浏览器原生 DOMParser 解析 .html/.htm
 * - 剥离 script/style/nav/header/footer/aside/noscript/template/svg 等非正文节点
 * - 块级元素间插入段落分隔，取正文纯文本
 * - 复用 textExtract.chunkDocUnits 的共享切块契约（~600-800 字/块、≤2000 字、≤20 块）
 */

import { chunkDocUnits, titleFromFilename, DocExtractError } from './textExtract';

import type { DocExtractResult } from './textExtract';

/** 需要整块剔除的非正文节点（选择器） */
const STRIP_SELECTOR = [
	'script',
	'style',
	'noscript',
	'template',
	'nav',
	'header',
	'footer',
	'aside',
	'svg',
	'iframe',
	'form',
].join(',');

/** 块级元素：遇到这些标签在文本流里补一个段落分隔，避免正文黏成一坨 */
const BLOCK_TAGS = new Set([
	'P',
	'DIV',
	'SECTION',
	'ARTICLE',
	'LI',
	'UL',
	'OL',
	'BLOCKQUOTE',
	'PRE',
	'TABLE',
	'TR',
	'H1',
	'H2',
	'H3',
	'H4',
	'H5',
	'H6',
	'BR',
	'HR',
	'FIGCAPTION',
	'DD',
	'DT',
]);

/**
 * 深度遍历取正文文本：块级元素前后补换行，标题前额外空行做段落分隔；
 * 已剔除干扰节点后，剩下的 textContent 即正文。
 */
function collectText(root: Element): string {
	const out: string[] = [];
	const walk = (node: Node): void => {
		if (node.nodeType === Node.TEXT_NODE) {
			const t = node.textContent ?? '';
			if (t.trim()) out.push(t.replace(/[ \t]+/g, ' '));
			return;
		}
		if (node.nodeType !== Node.ELEMENT_NODE) return;
		const el = node as Element;
		const isBlock = BLOCK_TAGS.has(el.tagName);
		if (isBlock) out.push('\n');
		for (const child of Array.from(el.childNodes)) walk(child);
		if (isBlock) out.push('\n');
	};
	for (const child of Array.from(root.childNodes)) walk(child);
	// 多空行压成段落分隔（\n\n），行内空白已在文本节点处理
	return out
		.join('')
		.replace(/\n{3,}/g, '\n\n')
		.split('\n')
		.map((l) => l.trim())
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

/**
 * HTML 文件 → 语义切块。
 * 解析失败/剥离后无正文 → DocExtractError 梗式拒收，零网络请求。
 */
export async function extractHtmlChunks(file: File): Promise<DocExtractResult> {
	const baseTitle = titleFromFilename(file.name);
	const raw = await file.text();

	let doc: Document;
	try {
		doc = new DOMParser().parseFromString(raw, 'text/html');
	} catch {
		throw new DocExtractError('这份 HTML 军师解析不动，是不是坏掉了？🥲', 'PARSE_FAILED');
	}

	// 剔除干扰节点（就地移除，剩下的才是正文）
	doc.querySelectorAll(STRIP_SELECTOR).forEach((el) => {
		el.remove();
	});

	const body = doc.body ?? doc.documentElement;
	const text = body ? collectText(body) : '';
	if (!text.trim()) {
		throw new DocExtractError('这份网页扒完脚本就没肉了，换份有正文的来 🫙', 'EMPTY');
	}

	// HTML 正文按段落累积切块（复用纯文本的段落语义）
	const units = text
		.split(/\n\s*\n/)
		.map((p) => p.trim())
		.filter(Boolean)
		.map((p) => ({ title: baseTitle, text: p }));

	const { chunks, skipped } = chunkDocUnits(units);
	if (chunks.length === 0) {
		throw new DocExtractError('这份网页军师啃了半天没啃出字，换个格式试试？🥲', 'EMPTY');
	}
	return { chunks, skipped };
}
