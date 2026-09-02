/**
 * AI 一期本地冒烟：文本拆解一次 + 视觉一次（1x1 测试图，失败不阻断）。
 * 运行：corepack pnpm exec tsx scripts/smoke-llm.ts（自行读取 ../.env）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { chatJSON, chatVision, listModels } from '../src/ai/client.js';
import { parseDrafts } from '../src/ai/parse.js';
import { buildParseImagePrompt, buildParseTextPrompt } from '../src/ai/prompts.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 与 init-schema 同款：自行读取 ../.env，已存在的环境变量优先
const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) {
	for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
		const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\S.*)\s*$/);
		if (!match) continue;
		let value = match[2];
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		if (process.env[match[1]] === undefined) {
			process.env[match[1]] = value;
		}
	}
}

// 解析百炼钥匙（冒烟脚本用环境变量里的共享钥匙即可）
const apiKey = process.env.DASHSCOPE_API_KEY;
if (!apiKey) {
	console.error(
		'[smoke-llm] 缺少 DASHSCOPE_API_KEY 环境变量，无法调用模型。请在 backend/.env 中配置。',
	);
	process.exit(1);
}

console.log('[smoke-llm] models:', JSON.stringify(listModels()));

// ---- 1) 文本拆解 ----
const textInput = '明天要交周报，下午3点开会';
console.log(`[smoke-llm] 文本输入: ${textInput}`);
const textRaw = await chatJSON(apiKey, [
	{ role: 'user', content: buildParseTextPrompt(textInput) },
]);
console.log('[smoke-llm] 文本原始回复:', textRaw);
const textParsed = parseDrafts(textRaw);
console.log('[smoke-llm] 文本解析结果:', JSON.stringify(textParsed, null, 2));

// ---- 2) 视觉（16x16 纯色 PNG；模型大概率说看不出任务，失败不阻断） ----
// 注：qwen-vl 要求宽高均 >10，1x1 会被 400 拒收
let crcTable: number[] | undefined;
function crc32(buf: Buffer): number {
	if (!crcTable) {
		crcTable = [];
		for (let n = 0; n < 256; n += 1) {
			let c = n;
			for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			crcTable.push(c >>> 0);
		}
	}
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(typeAndData));
	return Buffer.concat([len, typeAndData, crc]);
}

function testPngDataUrl(): string {
	const SIZE = 16;
	const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(SIZE, 0); // width
	ihdr.writeUInt32BE(SIZE, 4); // height
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // color type: truecolor
	// 每行：1 字节 filter 0 + SIZE 个 RGB 像素（红色）
	const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(SIZE * 3)]);
	for (let x = 0; x < SIZE; x += 1) {
		row[1 + x * 3] = 255;
	}
	const raw = deflateSync(Buffer.concat(Array.from({ length: SIZE }, () => row)));
	const png = Buffer.concat([
		signature,
		pngChunk('IHDR', ihdr),
		pngChunk('IDAT', raw),
		pngChunk('IEND', Buffer.alloc(0)),
	]);
	return `data:image/png;base64,${png.toString('base64')}`;
}

try {
	console.log('[smoke-llm] 视觉输入: 16x16 PNG dataUrl');
	const visionRaw = await chatVision(apiKey, testPngDataUrl(), buildParseImagePrompt());
	console.log('[smoke-llm] 视觉原始回复:', visionRaw);
	console.log('[smoke-llm] 视觉解析结果:', JSON.stringify(parseDrafts(visionRaw), null, 2));
} catch (err) {
	console.warn('[smoke-llm] 视觉调用失败（不阻断）:', err instanceof Error ? err.message : err);
}

console.log('[smoke-llm] 完成');
