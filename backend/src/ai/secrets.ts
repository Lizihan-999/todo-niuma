/**
 * 用户自带百炼 Key 的加解密：AES-256-GCM，node:crypto 零新依赖。
 * - 密钥 = sha256(process.env.AI_KEY_ENCRYPTION_SECRET)，惰性读取（照 auth.ts getSecret 风格）
 * - 密文格式：v1:<iv hex>:<tag hex>:<data hex>，v1 前缀备将来密钥轮换
 * - 接口永不回显明文，日志不拼 key
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { env } from '../env.js';

/** 与 app.ts 的 ApiError 同构：被统一错误中间件收敛为 { error, code? } */
export interface SecretError extends Error {
	status?: number;
	code?: string;
}

const CIPHER_PREFIX_V1 = 'v1:';
const CIPHER_PREFIX_V2 = 'v2:';
const SALT_BYTES = 16;

/** GCM 推荐 IV 长度 */
const IV_BYTES = 12;

/** 惰性获取原始主密钥 */
function getSecretString(): string {
	const secret = env.AI_KEY_ENCRYPTION_SECRET;
	if (!secret) {
		const err: SecretError = new Error(
			'服务端的钥匙柜还没配好（AI_KEY_ENCRYPTION_SECRET），暂时存不了你的钥匙',
		);
		err.status = 503;
		throw err;
	}
	return secret;
}

function deriveV2Key(secret: string, salt: Buffer): Buffer {
	return scryptSync(secret, salt, 32);
}

/** 加密明文 key → v2 密文（带每条独立随机盐 scrypt）；主密钥缺失抛 503 语义错误 */
export function encryptKey(plain: string): string {
	const secret = getSecretString();
	const salt = randomBytes(SALT_BYTES);
	const master = deriveV2Key(secret, salt);
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv('aes-256-gcm', master, iv);
	const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
	const tag = cipher.getAuthTag();
	return `${CIPHER_PREFIX_V2}${salt.toString('hex')}:${iv.toString('hex')}:${tag.toString('hex')}:${data.toString('hex')}`;
}

/**
 * 解密密文（兼容 v2 scrypt+salt 与历史 v1 sha256）→ 明文；任何失败返回 null。
 */
export function decryptKey(cipherText: string | null | undefined): string | null {
	if (typeof cipherText !== 'string') return null;
	const secret = env.AI_KEY_ENCRYPTION_SECRET;
	if (!secret) return null;
	try {
		if (cipherText.startsWith(CIPHER_PREFIX_V2)) {
			const [, saltHex, ivHex, tagHex, dataHex] = cipherText.split(':');
			if (!saltHex || !ivHex || !tagHex || !dataHex) return null;
			const master = deriveV2Key(secret, Buffer.from(saltHex, 'hex'));
			const decipher = createDecipheriv('aes-256-gcm', master, Buffer.from(ivHex, 'hex'));
			decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
			const plain = Buffer.concat([
				decipher.update(Buffer.from(dataHex, 'hex')),
				decipher.final(),
			]);
			return plain.toString('utf8');
		}
		if (!cipherText.startsWith(CIPHER_PREFIX_V1)) return null;
		const [, ivHex, tagHex, dataHex] = cipherText.split(':');
		if (!ivHex || !tagHex || !dataHex) return null;
		const master = createHash('sha256').update(secret).digest();
		const decipher = createDecipheriv('aes-256-gcm', master, Buffer.from(ivHex, 'hex'));
		decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
		const plain = Buffer.concat([
			decipher.update(Buffer.from(dataHex, 'hex')),
			decipher.final(),
		]);
		return plain.toString('utf8');
	} catch {
		return null;
	}
}

/** 掩码展示：sk-****后4位（永不回显明文） */
export function maskKey(plain: string): string {
	return `sk-****${plain.slice(-4)}`;
}
