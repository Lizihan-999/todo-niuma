/**
 * 四期阶段 5：.docx 文档提取（纯前端，永不上传二进制）
 * - mammoth 动态 import('mammoth/mammoth.browser')：独立 chunk，用户真选了 docx 才加载，不进首屏
 * - extractRawText({ arrayBuffer })：ArrayBuffer 输入，抽纯文本（不含样式/图片，正合知识库胃口）
 * - 复用 textExtract.chunkDocUnits 的共享切块契约（~600-800 字/块、≤2000 字、≤20 块）
 * - 解析失败/空文本/伪 docx（改扩展名的 txt）→ DocExtractError 梗式拒收，绝不触网
 */

import { chunkDocUnits, titleFromFilename, DocExtractError } from './textExtract';

import type { DocExtractResult } from './textExtract';

/** docx 魔数：ZIP 本地文件头 PK\x03\x04（改扩展名的 txt 通不过，直接梗式拒收） */
function isZipMagic(bytes: Uint8Array): boolean {
	return (
		bytes.length >= 4 &&
		bytes[0] === 0x50 &&
		bytes[1] === 0x4b &&
		bytes[2] === 0x03 &&
		bytes[3] === 0x04
	);
}

/**
 * .docx 文件 → 语义切块。
 * 全程本地解析：坏文件/伪 docx/空文本都在触网前拦下。
 */
export async function extractDocxChunks(file: File): Promise<DocExtractResult> {
	const baseTitle = titleFromFilename(file.name);
	const arrayBuffer = await file.arrayBuffer();

	// 伪 docx（改扩展名的 txt/空壳）：ZIP 魔数通不过，别浪费 mammoth 一趟
	if (!isZipMagic(new Uint8Array(arrayBuffer))) {
		throw new DocExtractError(
			'这份文件军师啃不动，换个格式试试？（伪装成 docx 可不行）🥲',
			'PARSE_FAILED',
		);
	}

	// 动态 import：mammoth 独立 chunk，不进首屏（CJS bundle，Vite 互操作下取 .default）
	const mammoth = (await import('mammoth/mammoth.browser')).default;

	let text: string;
	try {
		const result = await mammoth.extractRawText({ arrayBuffer });
		text = (result.value ?? '').trim();
	} catch {
		throw new DocExtractError(
			'这份 docx 军师啃不动，可能坏了，换个格式试试？🥲',
			'PARSE_FAILED',
		);
	}

	if (!text) {
		throw new DocExtractError('这份 docx 抽完是一片空白，塞点正文再来 🫙', 'EMPTY');
	}

	// docx 纯文本按段落（空行）累积切块，与 TXT 同语义
	const units = text
		.split(/\n\s*\n/)
		.map((p) => p.trim())
		.filter(Boolean)
		.map((p) => ({ title: baseTitle, text: p }));

	const { chunks, skipped } = chunkDocUnits(units);
	if (chunks.length === 0) {
		throw new DocExtractError('这份 docx 军师啃了半天没啃出字，换个格式试试？🥲', 'EMPTY');
	}
	return { chunks, skipped };
}
