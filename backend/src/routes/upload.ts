import { createHash } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import type { KbSource } from '@todo/shared';
import { embed, chatVision } from '../ai/client.js';
import { buildParseImagePrompt } from '../ai/prompts.js';
import { extractJSON, parseDrafts } from '../ai/parse.js';
import { getDatabaseUrl } from '../db.js';
import { KbRepo, type KbInsertInput } from '../kb-repo.js';
import { resolveUserKey } from './ai.js';
import type { TodoRepo } from '../repo.js';

/** KB 上传：单文件 20MB 限制 */
const kbUpload = multer({
	storage: multer.memoryStorage(),
	limits: { fileSize: 20 * 1024 * 1024 },
});

/** 图片上传：单文件 10MB 限制 */
const imageUpload = multer({
	storage: multer.memoryStorage(),
	limits: { fileSize: 10 * 1024 * 1024 },
});

/** 单用户知识库配额上限（与 kb.ts 一致） */
const KB_QUOTA_MAX = 500;

/** 文本分块大小（字符数） */
const CHUNK_SIZE = 1500;

function requestUserId(req: Request): string {
	return (req as unknown as { userId: string }).userId;
}

function sha256Hex(text: string): string {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 将长文本按段落/句子边界分块 */
function chunkText(text: string, maxSize: number = CHUNK_SIZE): string[] {
	if (text.length <= maxSize) return [text];
	const chunks: string[] = [];
	let remaining = text;
	while (remaining.length > 0) {
		if (remaining.length <= maxSize) {
			chunks.push(remaining);
			break;
		}
		// 尝试在 maxSize 范围内找最后一个换行或句号
		let splitAt = -1;
		const searchArea = remaining.slice(0, maxSize);
		const lastNewline = searchArea.lastIndexOf('\n');
		const lastPeriod = searchArea.lastIndexOf('\u3002');
		const lastDot = searchArea.lastIndexOf('. ');
		splitAt = Math.max(lastNewline, lastPeriod, lastDot);
		if (splitAt < maxSize * 0.3) {
			// 找不到好的分割点，硬切
			splitAt = maxSize;
		} else {
			splitAt += 1;
		}
		chunks.push(remaining.slice(0, splitAt).trim());
		remaining = remaining.slice(splitAt).trim();
	}
	return chunks.filter((c) => c.length > 0);
}

/** 根据 MIME/扩展名判断文件类型并提取文本 */
async function extractText(
	buffer: Buffer,
	mimetype: string,
	originalname: string,
	repo: TodoRepo,
	userId: string,
): Promise<{ text: string; source: KbSource }> {
	const ext = originalname.split('.').pop()?.toLowerCase() ?? '';

	// PDF
	if (mimetype === 'application/pdf' || ext === 'pdf') {
		const { PDFParse } = await import('pdf-parse');
		const parser = new PDFParse({ data: new Uint8Array(buffer) });
		try {
			const result = await parser.getText();
			return { text: result.text, source: 'pdf' };
		} finally {
			await parser.destroy();
		}
	}

	// DOCX
	if (
		mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
		ext === 'docx'
	) {
		const mammoth = await import('mammoth');
		const result = await mammoth.extractRawText({ buffer });
		return { text: result.value, source: 'note' };
	}

	// 纯文本 / Markdown
	if (ext === 'txt' || ext === 'md' || mimetype === 'text/plain' || mimetype === 'text/markdown') {
		return { text: buffer.toString('utf-8'), source: 'note' };
	}

	// 图片：调用 AI vision 生成描述
	if (
		['jpg', 'jpeg', 'png', 'webp'].includes(ext) ||
		mimetype.startsWith('image/')
	) {
		const mimeToUse = mimetype.startsWith('image/') ? mimetype : 'image/jpeg';
		const base64 = buffer.toString('base64');
		const dataUrl = `data:${mimeToUse};base64,${base64}`;
		const apiKey = await resolveUserKey(repo, userId);
		const raw = await chatVision(apiKey, dataUrl, buildParseImagePrompt());
		const obj = extractJSON(raw);
		const readText = typeof obj?.readText === 'string' ? obj.readText : '';
		const reply = typeof obj?.reply === 'string' ? obj.reply : '';
		const text = readText || reply || '（图片内容无法识别）';
		return { text, source: 'image' };
	}

	throw Object.assign(new Error(`不支持的文件类型：${ext || mimetype}`), { status: 400 });
}

export function createUploadRouter(repo: TodoRepo): Router {
	const router = Router();
	const kb = new KbRepo();

	// POST /api/kb/upload —— 文件上传到知识库
	router.post('/kb/upload', kbUpload.single('file'), async (req: Request, res: Response, next) => {
		try {
			if (!getDatabaseUrl()) {
				res.status(503).json({ error: '知识库是云端功能，服务端还没连上云库' });
				return;
			}

			const file = req.file;
			if (!file) {
				res.status(400).json({ error: '请上传文件（字段名 file）' });
				return;
			}

			const userId = requestUserId(req);

			// 配额检查
			const existing = await kb.count(userId);
			if (existing >= KB_QUOTA_MAX) {
				res.status(400).json({
					error: `知识库满了（上限 ${KB_QUOTA_MAX} 条），先删点旧的再塞`,
				});
				return;
			}

			// 提取文本
			const { text, source } = await extractText(
				file.buffer,
				file.mimetype,
				file.originalname,
				repo,
				userId,
			);

			if (!text.trim()) {
				res.status(400).json({ error: '文件中没有提取到有效文本' });
				return;
			}

			// 分块
			const chunks = chunkText(text.trim());
			const title = file.originalname.replace(/\.[^.]+$/, '');

			// 配额：现有 + 新增块数 <= 500
			if (existing + chunks.length > KB_QUOTA_MAX) {
				res.status(400).json({
					error: `知识库容量不足：已有 ${existing} 条，文件拆分为 ${chunks.length} 块，超出上限 ${KB_QUOTA_MAX}`,
				});
				return;
			}

			// 向量化 + 入库
			const apiKey = await resolveUserKey(repo, userId);
			const vectors = await embed(apiKey, chunks);
			const inputs: KbInsertInput[] = chunks.map((chunk, i) => ({
				title: chunks.length === 1 ? title : `${title} (${i + 1}/${chunks.length})`,
				content: chunk,
				source,
				sourceRef: file.originalname,
				contentHash: sha256Hex(chunk),
				embedding: vectors[i] ?? null,
			}));

			const result = await kb.createBatch(userId, inputs);
			res.status(201).json(result);
		} catch (err) {
			next(err);
		}
	});

	// POST /api/ai/parse-image-upload —— 图片上传识别（multipart 版本，与 JSON body 版 parse-image 等效）
	router.post('/ai/parse-image-upload', imageUpload.single('image'), async (req: Request, res: Response, next) => {
		try {
			const file = req.file;
			if (!file) {
				res.status(400).json({ error: '请上传图片（字段名 image）' });
				return;
			}

			const userId = requestUserId(req);
			const mimeToUse = file.mimetype.startsWith('image/') ? file.mimetype : 'image/jpeg';
			const base64 = file.buffer.toString('base64');
			const dataUrl = `data:${mimeToUse};base64,${base64}`;

			const apiKey = await resolveUserKey(repo, userId);
			const raw = await chatVision(apiKey, dataUrl, buildParseImagePrompt());
			const { items, dropped, readText } = parseDrafts(raw);
			const obj = extractJSON(raw);
			const reply = typeof obj?.reply === 'string' ? obj.reply : '';

			res.json({
				items,
				reply,
				dropped,
				...(readText ? { readText } : {}),
			});
		} catch (err) {
			next(err);
		}
	});

	return router;
}
