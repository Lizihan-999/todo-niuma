import { createHash } from "node:crypto";
import type { KbSource } from "@todo/shared";
import {
	type NextFunction,
	type Request,
	type Response,
	Router,
} from "express";
import multer from "multer";
import { chatVision, embed, getVisionModelOptions } from "../ai/client.js";
import { extractJSON, parseDrafts } from "../ai/parse.js";
import { buildParseImagePrompt } from "../ai/prompts.js";
import {
	authorizeAiCall,
	estimateAiCostFromTexts,
	recordAiUsage,
} from "../ai/quota.js";
import { getDatabaseUrl } from "../db.js";
import { flagOff } from "../flags.js";
import { type KbInsertInput, KbRepo } from "../kb-repo.js";
import { assertContentAllowed } from "../middleware/content-security.js";
import type { TodoRepo } from "../repo.js";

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
const MAX_DOCX_UNCOMPRESSED_BYTES = 25 * 1024 * 1024;

function badRequest(message: string): Error {
	return Object.assign(new Error(message), { status: 400 });
}

function detectImageMime(
	buf: Buffer,
): "image/jpeg" | "image/png" | "image/webp" | "image/gif" | null {
	if (buf.length < 12) return null;
	if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
		return "image/jpeg";
	if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
		return "image/png";
	if (
		buf.subarray(0, 4).toString("ascii") === "RIFF" &&
		buf.subarray(8, 12).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}
	const head6 = buf.subarray(0, 6).toString("ascii");
	if (head6 === "GIF87a" || head6 === "GIF89a") return "image/gif";
	return null;
}

/** 从 ZIP 中央目录 / 本地文件头保守统计未压缩体积，防止 DOCX 压缩炸弹 */
function checkZipUncompressedLimit(
	buf: Buffer,
	maxBytes = MAX_DOCX_UNCOMPRESSED_BYTES,
): void {
	if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) {
		throw badRequest("不是有效的 DOCX 文件（签名校验失败）");
	}
	let total = 0;
	let pos = 0;
	while (pos + 30 <= buf.length) {
		const sig = buf.readUInt32LE(pos);
		if (sig !== 0x04034b50) break;
		const compSize = buf.readUInt32LE(pos + 18);
		const uncompSize = buf.readUInt32LE(pos + 22);
		const nameLen = buf.readUInt16LE(pos + 26);
		const extraLen = buf.readUInt16LE(pos + 28);
		total += uncompSize;
		if (total > maxBytes) {
			throw badRequest("DOCX 解压后体积过大，超过安全上限");
		}
		const step = 30 + nameLen + extraLen + compSize;
		if (step <= 30) break;
		pos += step;
	}
}

function isProbablyUtf8Text(buf: Buffer): boolean {
	const sample = buf.subarray(0, 8192);
	return !sample.includes(0);
}

function requestUserId(req: Request): string {
	return (req as unknown as { userId: string }).userId;
}

function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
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
		let splitAt = -1;
		const searchArea = remaining.slice(0, maxSize);
		const lastNewline = searchArea.lastIndexOf("\n");
		const lastPeriod = searchArea.lastIndexOf("\u3002");
		const lastDot = searchArea.lastIndexOf(". ");
		splitAt = Math.max(lastNewline, lastPeriod, lastDot);
		if (splitAt < maxSize * 0.3) {
			splitAt = maxSize;
		} else {
			splitAt += 1;
		}
		chunks.push(remaining.slice(0, splitAt).trim());
		remaining = remaining.slice(splitAt).trim();
	}
	return chunks.filter((c) => c.length > 0);
}

/** 根据魔数/扩展名校验文件类型并提取文本（图片识图严格走配额记账） */
async function extractText(
	buffer: Buffer,
	mimetype: string,
	originalname: string,
	repo: TodoRepo,
	userId: string,
): Promise<{ text: string; source: KbSource }> {
	const ext = originalname.split(".").pop()?.toLowerCase() ?? "";

	if (mimetype === "application/pdf" || ext === "pdf") {
		if (buffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
			throw badRequest("不是有效的 PDF 文件");
		}
		const { PDFParse } = await import("pdf-parse");
		const parser = new PDFParse({ data: new Uint8Array(buffer) });
		try {
			const result = await parser.getText();
			return { text: result.text, source: "pdf" };
		} finally {
			await parser.destroy();
		}
	}

	if (
		mimetype ===
			"application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
		ext === "docx"
	) {
		checkZipUncompressedLimit(buffer);
		const mammoth = await import("mammoth");
		const result = await mammoth.extractRawText({ buffer });
		return { text: result.value, source: "note" };
	}

	if (
		ext === "txt" ||
		ext === "md" ||
		mimetype === "text/plain" ||
		mimetype === "text/markdown"
	) {
		if (!isProbablyUtf8Text(buffer)) {
			throw badRequest("文本文件包含非法二进制内容");
		}
		return { text: buffer.toString("utf-8"), source: "note" };
	}

	const detectedImgMime = detectImageMime(buffer);
	if (detectedImgMime) {
		const dataUrl = `data:${detectedImgMime};base64,${buffer.toString("base64")}`;
		const promptText = buildParseImagePrompt();
		const visionModel = getVisionModelOptions()[0] ?? "qwen-vl-plus";
		const auth = await authorizeAiCall(repo, userId, "parse_image");
		const started = Date.now();
		let raw = "";
		try {
			raw = await chatVision(auth.apiKey, dataUrl, promptText, {
				model: visionModel,
			});
			const est = estimateAiCostFromTexts(promptText, raw);
			await recordAiUsage({
				userId,
				feature: "parse_image",
				model: visionModel,
				usedSharedKey: auth.usedSharedKey,
				reservationId: auth.reservationId,
				tokensIn: est.tokensIn + 1024,
				tokensOut: est.tokensOut,
				latencyMs: Date.now() - started,
				status: "ok",
			});
		} catch (err) {
			await recordAiUsage({
				userId,
				feature: "parse_image",
				model: visionModel,
				usedSharedKey: auth.usedSharedKey,
				reservationId: auth.reservationId,
				latencyMs: Date.now() - started,
				status: "failed",
				errorCode: (err as { code?: string })?.code,
			});
			throw err;
		}
		const obj = extractJSON(raw);
		const readText = typeof obj?.readText === "string" ? obj.readText : "";
		const reply = typeof obj?.reply === "string" ? obj.reply : "";
		const text = readText || reply || "（图片内容无法识别）";
		return { text, source: "image" };
	}

	throw badRequest(
		`不支持的文件类型或文件内容与扩展名不符：${ext || mimetype}`,
	);
}

export function createUploadRouter(
	repo: TodoRepo,
	checkContent: typeof assertContentAllowed = assertContentAllowed,
): Router {
	const router = Router();
	const kb = new KbRepo();

	// POST /api/kb/upload —— 先检验开关与云库，再进 multer 解析，避免白白缓冲 20MB
	router.post(
		"/kb/upload",
		(_req: Request, res: Response, next: NextFunction) => {
			if (flagOff("KB_UPLOAD")) {
				res
					.status(503)
					.json({ error: "知识库文件上传暂未开放（KB_UPLOAD=off）" });
				return;
			}
			if (!getDatabaseUrl()) {
				res.status(503).json({ error: "知识库是云端功能，服务端还没连上云库" });
				return;
			}
			next();
		},
		kbUpload.single("file"),
		async (req: Request, res: Response, next) => {
			try {
				const file = req.file;
				if (!file) {
					res.status(400).json({ error: "请上传文件（字段名 file）" });
					return;
				}

				const userId = requestUserId(req);
				const existing = await kb.count(userId);
				if (existing >= KB_QUOTA_MAX) {
					res.status(400).json({
						error: `知识库满了（上限 ${KB_QUOTA_MAX} 条），先删点旧的再塞`,
					});
					return;
				}

				const { text, source } = await extractText(
					file.buffer,
					file.mimetype,
					file.originalname,
					repo,
					userId,
				);

				if (!text.trim()) {
					res.status(400).json({ error: "文件中没有提取到有效文本" });
					return;
				}

				const chunks = chunkText(text.trim());
				const title = file.originalname.replace(/\.[^.]+$/, "");

				if (existing + chunks.length > KB_QUOTA_MAX) {
					res.status(400).json({
						error: `知识库容量不足：已有 ${existing} 条，文件拆分为 ${chunks.length} 块，超出上限 ${KB_QUOTA_MAX}`,
					});
					return;
				}

				await checkContent(req, [title, text]);

				const est = estimateAiCostFromTexts(chunks.join("\n"), "");
				const auth = await authorizeAiCall(repo, userId, "embed", {
					estimatedTokensIn: est.tokensIn,
				});
				const started = Date.now();
				let vectors: number[][];
				try {
					vectors = await embed(auth.apiKey, chunks);
					await recordAiUsage({
						userId,
						feature: "embed",
						model: process.env.AI_EMBED_MODEL ?? "text-embedding-v4",
						usedSharedKey: auth.usedSharedKey,
						reservationId: auth.reservationId,
						tokensIn: est.tokensIn,
						tokensOut: 0,
						latencyMs: Date.now() - started,
						status: "ok",
					});
				} catch (err) {
					await recordAiUsage({
						userId,
						feature: "embed",
						model: process.env.AI_EMBED_MODEL ?? "text-embedding-v4",
						usedSharedKey: auth.usedSharedKey,
						reservationId: auth.reservationId,
						latencyMs: Date.now() - started,
						status: "failed",
						errorCode: (err as { code?: string })?.code,
					});
					throw err;
				}
				const inputs: KbInsertInput[] = chunks.map((chunk, i) => ({
					title:
						chunks.length === 1
							? title
							: `${title} (${i + 1}/${chunks.length})`,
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
		},
	);

	// POST /api/ai/parse-image-upload —— 图片上传识别（校验开关 + 魔数）
	router.post(
		"/ai/parse-image-upload",
		(_req: Request, res: Response, next: NextFunction) => {
			if (flagOff("AI_IMAGE_PARSE")) {
				res
					.status(503)
					.json({ error: "识图拆解功能暂未开放（AI_IMAGE_PARSE=off）" });
				return;
			}
			next();
		},
		imageUpload.single("image"),
		async (req: Request, res: Response, next) => {
			try {
				const file = req.file;
				if (!file) {
					res.status(400).json({ error: "请上传图片（字段名 image）" });
					return;
				}
				const detectedMime = detectImageMime(file.buffer);
				if (!detectedMime) {
					res
						.status(400)
						.json({ error: "仅支持真实 JPEG / PNG / WebP / GIF 图片文件" });
					return;
				}

				const userId = requestUserId(req);
				const dataUrl = `data:${detectedMime};base64,${file.buffer.toString("base64")}`;
				const visionModel = getVisionModelOptions()[0] ?? "qwen-vl-plus";
				const promptText = buildParseImagePrompt();
				const auth = await authorizeAiCall(repo, userId, "parse_image");
				const started = Date.now();
				let raw = "";
				try {
					raw = await chatVision(auth.apiKey, dataUrl, promptText, {
						model: visionModel,
					});
					const est = estimateAiCostFromTexts(promptText, raw);
					await recordAiUsage({
						userId,
						feature: "parse_image",
						model: visionModel,
						usedSharedKey: auth.usedSharedKey,
						reservationId: auth.reservationId,
						tokensIn: est.tokensIn + 1024,
						tokensOut: est.tokensOut,
						latencyMs: Date.now() - started,
						status: "ok",
					});
				} catch (err) {
					await recordAiUsage({
						userId,
						feature: "parse_image",
						model: visionModel,
						usedSharedKey: auth.usedSharedKey,
						reservationId: auth.reservationId,
						latencyMs: Date.now() - started,
						status: "failed",
						errorCode: (err as { code?: string })?.code,
					});
					throw err;
				}
				const { items, dropped, readText } = parseDrafts(raw);
				const obj = extractJSON(raw);
				const reply = typeof obj?.reply === "string" ? obj.reply : "";

				res.json({
					items,
					reply,
					dropped,
					aiGenerated: true,
					...(readText ? { readText } : {}),
				});
			} catch (err) {
				next(err);
			}
		},
	);

	return router;
}
