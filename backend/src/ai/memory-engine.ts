import { createHash } from 'node:crypto';
import { embed } from './client.js';
import { hybridSearch } from './hybrid.js';
import { resolveRagProviderMode } from './rag-policy.js';
import type { MemorySource } from './memory-governance.js';
import { getDatabaseUrl } from '../db.js';
import { env } from '../env.js';
import { MemoryRepo, type MemoryKind, type UserMemory } from '../memory-repo.js';

const KIND_WEIGHT: Record<MemoryKind, number> = {
	observation: 1.12,
	preference: 1.08,
	fact: 1.0,
	recap: 0.94,
};

function sha256Hex(text: string): string {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

export interface ScoredMemory {
	kind: MemoryKind;
	content: string;
	confidence: number | null;
	createdAt: string;
	salience: number;
}

/**
 * 时序 + 情景显著性排序：融合语义命中位次、时间衰减（30 天半衰期）、置信度与类别权重。
 */
export function rankMemoriesBySalience(
	memories: UserMemory[],
	semanticOrder: string[] = [],
	nowMs: number = Date.now(),
): ScoredMemory[] {
	const rankMap = new Map<string, number>();
	semanticOrder.forEach((content, idx) => {
		if (!rankMap.has(content)) rankMap.set(content, idx);
	});

	const halfLifeMs = 30 * 24 * 60 * 60 * 1000;
	return memories
		.map((m) => {
			const ageMs = Math.max(
				0,
				nowMs - Date.parse(m.createdAt || new Date(nowMs).toISOString()),
			);
			const recencyScore = Math.exp((-Math.LN2 * ageMs) / halfLifeMs);
			const rank = rankMap.get(m.content);
			const semanticScore = rank !== undefined ? 1 / (1 + rank * 0.35) : 0.35;
			const conf = m.confidence !== null ? Math.min(1, Math.max(0.2, m.confidence)) : 0.8;
			const kindWeight = KIND_WEIGHT[m.kind] ?? 1.0;
			const salience = Number(
				((semanticScore * 0.55 + recencyScore * 0.45) * conf * kindWeight).toFixed(4),
			);
			return {
				kind: m.kind,
				content: m.content,
				confidence: m.confidence,
				createdAt: m.createdAt,
				salience,
			};
		})
		.sort((a, b) => b.salience - a.salience);
}

/**
 * 为目标规划 / 动态重排召回用户长期记忆（工作习惯、时间约束、历史延期教训）。
 * 无云库或检索失败时静默返回空串，绝不阻断规划流程。
 */
export async function recallPlannerMemories(
	apiKey: string,
	userId: string,
	goal: string,
	limit = 6,
): Promise<string> {
	if (!getDatabaseUrl() || env.REPO_MODE === 'json') return '';
	const repo = new MemoryRepo();
	try {
		const [hits, recent] = await Promise.all([
			hybridSearch('memory', { apiKey, userId, query: goal }, limit).catch(() => []),
			repo.list(userId, { limit: 12 }).catch(() => []),
		]);
		const merged = new Map<string, UserMemory>();
		for (const item of recent) merged.set(item.content, item);
		for (const hit of hits) {
			if (!merged.has(hit.content)) {
				merged.set(hit.content, {
					id: hit.content,
					kind: 'observation',
					content: hit.content,
					confidence: 0.85,
					createdAt: new Date().toISOString(),
				});
			}
		}
		if (merged.size === 0) return '';
		const ranked = rankMemoriesBySalience(
			[...merged.values()],
			hits.map((h) => h.content),
		).slice(0, limit);
		return ranked.map((m) => `- [${m.kind}] ${m.content}`).join('\n');
	} catch {
		return '';
	}
}

/**
 * 情景记忆自动沉淀：在记录任务阻塞原因或完成周复盘后，去重写入 user_memories。
 * 失败静默降级，绝不打断主业务写入。
 */
export async function consolidateEpisodicMemory(input: {
	userId: string;
	kind: MemoryKind;
	content: string;
	apiKey?: string;
	confidence?: number;
	source?: MemorySource;
}): Promise<{ saved: boolean; duplicate: boolean }> {
	if (!getDatabaseUrl() || env.REPO_MODE === 'json') {
		return { saved: false, duplicate: false };
	}
	const trimmed = input.content.trim().slice(0, 500);
	if (!trimmed) return { saved: false, duplicate: false };
	try {
		let embedding: number[] | null = null;
		const policy = resolveRagProviderMode({ apiKey: input.apiKey });
		if (input.apiKey && policy.mode === 'live_dashscope') {
			try {
				const [vec] = await embed(input.apiKey, [trimmed]);
				embedding = vec ?? null;
			} catch {
				embedding = null;
			}
		}
		const out = await new MemoryRepo().create(input.userId, {
			kind: input.kind,
			content: trimmed,
			contentHash: sha256Hex(trimmed),
			embedding,
			confidence: input.confidence ?? 0.85,
			source: input.source ?? 'blocker_feedback',
		});
		return { saved: !out.duplicate && Boolean(out.memory), duplicate: out.duplicate };
	} catch {
		return { saved: false, duplicate: false };
	}
}
