/**
 * 用户自带百炼 Key 的加解密：AES-256-GCM，node:crypto 零新依赖。
 * - 密钥 = sha256(process.env.AI_KEY_ENCRYPTION_SECRET)，惰性读取（照 auth.ts getSecret 风格）
 * - 密文格式：v1:<iv hex>:<tag hex>:<data hex>，v1 前缀备将来密钥轮换
 * - 接口永不回显明文，日志不拼 key
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { env } from '../env.js';

/** 与 app.ts 的 ApiError 同构：被统一错误中间件收敛为 { error, code? } */
export interface SecretError extends Error {
	status?: number;
	code?: string;
}

const CIPHER_PREFIX = 'v1:';

/** GCM 推荐 IV 长度 */
const IV_BYTES = 12;

/** 惰性获取加密主密钥：缺失时抛 503 语义错误（请求期才检查，模块加载零副作用） */
function getMasterKey(): Buffer {
	const secret = env.AI_KEY_ENCRYPTION_SECRET;
	if (!secret) {
		const err: SecretError = new Error('服务端的钥匙柜还没配好（AI_KEY_ENCRYPTION_SECRET），暂时存不了你的钥匙');
		err.status = 503;
		throw err;
	}
	return createHash('sha256').update(secret).digest();
}

/** 加密明文 key → v1 密文；主密钥缺失抛 503 语义错误 */
export function encryptKey(plain: string): string {
	const master = getMasterKey();
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv('aes-256-gcm', master, iv);
	const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
	const tag = cipher.getAuthTag();
	return `${CIPHER_PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${data.toString('hex')}`;
}

/**
 * 解密 v1 密文 → 明文；任何失败（非 v1 前缀/主密钥缺失/篡改/畸形）返回 null，
 * 调用方按"未配置"处理（功能自愈：引导用户重填）。
 */
export function decryptKey(cipherText: string | null | undefined): string | null {
	if (typeof cipherText !== 'string' || !cipherText.startsWith(CIPHER_PREFIX)) return null;
	const secret = env.AI_KEY_ENCRYPTION_SECRET;
	if (!secret) return null;
	try {
		const [, ivHex, tagHex, dataHex] = cipherText.split(':');
		if (!ivHex || !tagHex || !dataHex) return null;
		const master = createHash('sha256').update(secret).digest();
		const decipher = createDecipheriv('aes-256-gcm', master, Buffer.from(ivHex, 'hex'));
		decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
		const plain = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
		return plain.toString('utf8');
	} catch {
		return null;
	}
}

/** 掩码展示：sk-****后4位（永不回显明文） */
export function maskKey(plain: string): string {
	return `sk-****${plain.slice(-4)}`;
}
