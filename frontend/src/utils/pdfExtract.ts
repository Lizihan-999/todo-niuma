/**
 * 三期阶段 5.2：PDF 文本提取（纯前端，永不上传二进制）
 * - `pdfjs-dist` 动态 import：独立 chunk，用户真选了 PDF 才加载，不进首屏
 * - worker 用 `?url` 导入打包成静态资源：Vite 构建下稳定，版本与 pdfjs-dist 锁定同步（6.3.289）
 * - 逐页 `getTextContent()`：transform[5]=Y（越大越靠上）、transform[4]=X，按 Y 聚行、行内按 X 排序还原行序
 * - 切块：按行（段落近似）累积 ~600-800 字一刀，单块 ≤2000 字，≤20 块（超出截断并告知）
 */

/** 契约配额（与后端 kb-validate 一致）：单块 ≤2000 字、≤20 块、≤30 页 */
const MAX_PAGES = 30;
const MAX_CHUNKS = 20;
const CHUNK_HARD_MAX = 2000;
const CHUNK_FLUSH_AT = 600;

import type { PDFDocumentProxy } from 'pdfjs-dist';

export interface PdfExtractProgress {
	page: number;
	totalPages: number;
}

export interface PdfExtractResult {
	chunks: string[];
	/** 1 起页码：无可提取文本的页（扫描/图片页），供 toast 告知 */
	emptyPages: number[];
	totalPages: number;
	/** 块数超上限被截尾时为 true */
	truncated: boolean;
}

export class PdfExtractError extends Error {
	readonly code: 'TOO_MANY_PAGES' | 'EMPTY' | 'PARSE_FAILED';

	constructor(message: string, code: 'TOO_MANY_PAGES' | 'EMPTY' | 'PARSE_FAILED') {
		super(message);
		this.name = 'PdfExtractError';
		this.code = code;
	}
}

/** pdfjs TextContent 条目里我们只用到这几个字段（结构化窄类型，不引内部 d.ts） */
interface PdfTextItemLike {
	str?: string;
	transform?: number[];
	height?: number;
}

/** 同一行的 Y 坐标容差：基线轻微抖动不拆行 */
const LINE_Y_TOLERANCE = 3;

/** 判断是否 ASCII 字母/数字：两侧都是才补空格，中文之间不加 */
function isAsciiWord(ch: string | undefined): boolean {
	return !!ch && /[A-Za-z0-9]/.test(ch);
}

/**
 * 把一页的 TextContent 还原成按阅读顺序的文本：
 * Y 降序（页面坐标 Y 越大越靠上）聚行，行内 X 升序拼接；
 * 英文单词间补空格，中文之间直接连。
 */
function pageTextFromItems(items: unknown[]): string {
	const texts = items
		.filter((it): it is PdfTextItemLike => typeof (it as PdfTextItemLike).str === 'string')
		.filter((it) => (it.str ?? '').trim().length > 0);
	if (texts.length === 0) return '';

	const sorted = [...texts].sort((a, b) => {
		const ay = a.transform?.[5] ?? 0;
		const by = b.transform?.[5] ?? 0;
		if (Math.abs(ay - by) > LINE_Y_TOLERANCE) return by - ay;
		return (a.transform?.[4] ?? 0) - (b.transform?.[4] ?? 0);
	});

	const lines: string[] = [];
	let current = '';
	let lastY: number | null = null;
	let prevStr = '';
	for (const it of sorted) {
		const y = it.transform?.[5] ?? 0;
		const str = (it.str ?? '').replace(/\s+/g, ' ').trim();
		if (!str) continue;
		if (lastY === null || Math.abs(y - lastY) > LINE_Y_TOLERANCE) {
			if (current) lines.push(current);
			current = str;
		} else {
			const sep = isAsciiWord(prevStr.at(-1)) && isAsciiWord(str[0]) ? ' ' : '';
			current += sep + str;
		}
		lastY = y;
		prevStr = str;
	}
	if (current) lines.push(current);
	return lines.join('\n');
}

/**
 * 全文切块：按行累积，达到 ~600 字即收一块（典型块 600-800 字）；
 * 超长单行硬切 ≤2000；最多 20 块，超出截尾。
 */
export function chunkText(full: string): { chunks: string[]; truncated: boolean } {
	const units = full
		.split('\n')
		.map((s) => s.trim())
		.filter(Boolean);
	const chunks: string[] = [];
	let buf = '';
	const flush = (): void => {
		if (buf.trim()) chunks.push(buf.trim());
		buf = '';
	};
	for (const unit of units) {
		if (unit.length > CHUNK_HARD_MAX) {
			// 超长行（无换行的怪排版）：先落当前缓冲，再按硬上限切片
			flush();
			for (let i = 0; i < unit.length; i += CHUNK_HARD_MAX) {
				chunks.push(unit.slice(i, i + CHUNK_HARD_MAX));
			}
			continue;
		}
		if (buf && buf.length + unit.length + 1 > CHUNK_HARD_MAX) flush();
		buf += (buf ? '\n' : '') + unit;
		if (buf.length >= CHUNK_FLUSH_AT) flush();
	}
	flush();
	const truncated = chunks.length > MAX_CHUNKS;
	return { chunks: chunks.slice(0, MAX_CHUNKS), truncated };
}

/**
 * 提取并切块：进度逐页回调；
 * 总文本为空（扫描件）→ PdfExtractError('EMPTY')，由调用方梗式拒收；
 * 超 30 页 → PdfExtractError('TOO_MANY_PAGES') 拒收。
 */
export async function extractPdfChunks(
	file: File,
	onProgress?: (p: PdfExtractProgress) => void,
): Promise<PdfExtractResult> {
	// 动态 import：pdfjs 独立 chunk，不进首屏
	const pdfjs = await import('pdfjs-dist');
	// worker 走 ?url 静态资源：构建产物独立文件，版本锁死随包升级
	const { default: workerUrl } = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
	pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

	const loadingTask = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
	let doc: PDFDocumentProxy;
	try {
		doc = await loadingTask.promise;
	} catch {
		throw new PdfExtractError('这个 PDF 读不出来，文件可能坏了 🥲', 'PARSE_FAILED');
	}

	try {
		if (doc.numPages > MAX_PAGES) {
			throw new PdfExtractError(
				`这 PDF 有 ${doc.numPages} 页，超出军师的 30 页上限，拆薄点再来 📚`,
				'TOO_MANY_PAGES',
			);
		}

		const pageTexts: string[] = [];
		const emptyPages: number[] = [];
		for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
			const page = await doc.getPage(pageNo);
			const content = await page.getTextContent();
			const text = pageTextFromItems(content.items as unknown[]);
			pageTexts.push(text);
			if (!text.trim()) emptyPages.push(pageNo);
			page.cleanup();
			onProgress?.({ page: pageNo, totalPages: doc.numPages });
		}

		const full = pageTexts
			.map((t) => t.trim())
			.filter(Boolean)
			.join('\n\n')
			.trim();
		if (!full) {
			// 扫描件/无文本层：按契约梗式拒收并引导识图通道
			throw new PdfExtractError('扫描件军师暂时啃不动，截图走识图通道吧', 'EMPTY');
		}

		const { chunks, truncated } = chunkText(full);
		return { chunks, emptyPages, totalPages: doc.numPages, truncated };
	} finally {
		void loadingTask.destroy();
	}
}
