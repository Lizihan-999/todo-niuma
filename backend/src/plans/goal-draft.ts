import { randomUUID } from 'node:crypto';
import { extractJSON, parseDrafts } from '../ai/parse.js';
import type { PlanItem } from './types.js';

/** The model's grouping is advisory; every task is validated again at approval. */
export function parseGoalDraft(
	raw: string,
	goal: string,
	today: string,
	targetDate?: string,
): PlanItem[] {
	const obj = extractJSON(raw);
	if (!Array.isArray(obj?.phases)) return [];
	const evidence = typeof obj.deadlineEvidence === 'string' ? obj.deadlineEvidence.trim() : '';
	const explicit =
		/^(\d{4})-(\d{2})-(\d{2})$/.exec(evidence) ??
		/^(\d{4})年(\d{1,2})月(\d{1,2})日$/.exec(evidence);
	const evidencedDate =
		explicit && goal.includes(evidence)
			? `${explicit[1]}-${explicit[2].padStart(2, '0')}-${explicit[3].padStart(2, '0')}`
			: undefined;
	const deadline = targetDate ?? evidencedDate;
	const output: PlanItem[] = [];
	for (const phase of obj.phases.slice(0, 6)) {
		if (typeof phase !== 'object' || phase === null) continue;
		const record = phase as Record<string, unknown>;
		const phaseTitle =
			typeof record.title === 'string' ? record.title.trim().slice(0, 100) : '';
		if (!phaseTitle || !Array.isArray(record.items)) continue;
		const phaseId = randomUUID();
		const items = parseDrafts(JSON.stringify({ items: record.items })).items;
		for (const item of items) {
			if (output.length >= 20) break;
			const dueDate =
				deadline && item.dueDate && item.dueDate >= today && item.dueDate <= deadline
					? item.dueDate
					: undefined;
			output.push({
				id: randomUUID(),
				phaseId,
				phaseTitle,
				title: item.title,
				priority: item.priority,
				...(item.description ? { description: item.description } : {}),
				...(dueDate ? { dueDate } : {}),
			});
		}
	}
	return output;
}
