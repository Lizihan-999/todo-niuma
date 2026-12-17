import type { AiError } from './client.js';
import { decryptKey } from './secrets.js';
import { env } from '../env.js';
import type { TodoRepo } from '../repo.js';

export interface ResolvedUserKey {
	apiKey: string;
	source: 'byok' | 'shared';
}

/** Resolve the current user's key and whether it falls back to the platform shared key. */
export async function resolveUserKeyWithSource(
	repo: TodoRepo,
	userId: string,
): Promise<ResolvedUserKey> {
	const rawEnc =
		typeof repo.getEncryptedAiKey === 'function' ? await repo.getEncryptedAiKey(userId) : null;
	const plain = decryptKey(rawEnc);
	if (plain) return { apiKey: plain, source: 'byok' };
	const sharedFallback = process.env.AI_SHARED_KEY_FALLBACK ?? env.AI_SHARED_KEY_FALLBACK;
	const sharedKey = process.env.DASHSCOPE_API_KEY ?? env.DASHSCOPE_API_KEY;
	if (sharedFallback === 'on' && sharedKey) {
		return { apiKey: sharedKey, source: 'shared' };
	}
	const err: AiError = new Error('军师要你自己的钥匙：去设置中心配一个百炼 Key');
	err.status = 402;
	err.code = 'AI_KEY_REQUIRED';
	throw err;
}

/** Resolve the current user's key for every request; never cache it across users. */
export async function resolveUserKey(repo: TodoRepo, userId: string): Promise<string> {
	return (await resolveUserKeyWithSource(repo, userId)).apiKey;
}
