import type { ChatUsage, SessionUsage } from './types';

/** 保留历史模型明细；缺失明细的旧记录不能归到最新一次模型上。 */
export function accumulateUsage(previous: SessionUsage | null, next: ChatUsage): SessionUsage {
	const byModel: NonNullable<SessionUsage['byModel']> = Object.create(null);
	for (const source of [previous?.byModel, next.byModel]) {
		for (const [model, usage] of Object.entries(source ?? {})) {
			if (!byModel[model]) byModel[model] = { prompt_tokens: 0, completion_tokens: 0 };
			const part = byModel[model];
			part.prompt_tokens += usage.prompt_tokens;
			part.completion_tokens += usage.completion_tokens;
		}
	}
	return {
		tokensIn: (previous?.tokensIn ?? 0) + next.prompt_tokens,
		tokensOut: (previous?.tokensOut ?? 0) + next.completion_tokens,
		byModel,
		usageComplete:
			(!previous ||
				previous.usageComplete === true ||
				(previous.tokensIn === 0 &&
					previous.tokensOut === 0 &&
					previous.usageComplete !== false)) &&
			next.usageComplete === true,
		model: next.model,
	};
}
