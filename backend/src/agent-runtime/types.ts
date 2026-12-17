export interface ToolRunResult {
	ok: boolean;
	error?: string;
	summary?: string;
	[key: string]: unknown;
}

export interface UsageSum {
	byModel: Record<string, { prompt_tokens: number; completion_tokens: number }>;
	usageComplete: boolean;
	prompt_tokens: number;
	completion_tokens: number;
}
