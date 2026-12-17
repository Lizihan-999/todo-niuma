import type { AiError } from './client.js';

export type RagProviderMode = 'offline_local' | 'live_dashscope';

export interface RagModeResolution {
	mode: RagProviderMode;
	strictLive: boolean;
}

export function isAiKeyRequiredError(err: unknown): boolean {
	return (
		typeof err === 'object' &&
		err !== null &&
		(err as { code?: unknown }).code === 'AI_KEY_REQUIRED'
	);
}

export function makeAiKeyRequiredError(
	message = '实时云端检索/重排需要配置 DASHSCOPE_API_KEY 或用户百炼密钥',
): AiError {
	const err: AiError = new Error(message);
	err.status = 402;
	err.code = 'AI_KEY_REQUIRED';
	return err;
}

/**
 * 惰性解析 RAG 提供方模式（绝不读取 NODE_ENV === 'test'，保留 fetch mock 与 --live --send）。
 * Key 解析严格使用 `??`（绝不用 `||`），防止空串 BYOK 静默退回平台共享钥匙。
 */
export function resolveRagProviderMode(opts?: {
	live?: boolean;
	send?: boolean;
	apiKey?: string;
}): RagModeResolution {
	if (opts?.live === false) {
		return { mode: 'offline_local', strictLive: false };
	}
	if (opts?.live === true && !opts?.send) {
		throw new Error('live mode requires explicit --send flag');
	}

	const rawMode = (process.env.AI_RAG_MODE ?? '').trim();
	const liveEmbed = process.env.AI_LIVE_EMBED === 'on';
	const explicitLive =
		Boolean(opts?.live && opts?.send) ||
		rawMode === 'live' ||
		rawMode === 'live_dashscope' ||
		liveEmbed;

	if (explicitLive) {
		const resolvedKey = (opts?.apiKey ?? process.env.DASHSCOPE_API_KEY ?? '').trim();
		if (!resolvedKey) {
			throw makeAiKeyRequiredError();
		}
		return { mode: 'live_dashscope', strictLive: true };
	}

	if (rawMode === 'offline' || rawMode === 'offline_local') {
		return { mode: 'offline_local', strictLive: false };
	}

	if (opts?.apiKey?.trim()) {
		return { mode: 'live_dashscope', strictLive: false };
	}
	return { mode: 'offline_local', strictLive: false };
}
