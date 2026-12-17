import type { HybridHit } from './hybrid.js';

/** 每条资料正文进入提示词的最大字符数。来源和编号另行计入少量开销。 */
export const RAG_EXCERPT_MAX_CHARS = 300;

function addHanTerms(terms: Set<string>, term: string): void {
	if (term.length >= 2 && term.length <= 12) terms.add(term);
	// 中文提问通常是完整句子；用较长的字串定位相关段落，避免只搜整句。
	for (const width of [4, 3, 2]) {
		for (let i = 0; i + width <= term.length && terms.size < 72; i += 1) {
			terms.add(term.slice(i, i + width));
		}
	}
}

function queryTerms(query: string): string[] {
	const terms = new Set<string>();
	const groups = query.slice(0, 200).match(/[\p{Script=Han}]+|[A-Za-z0-9]+/gu) ?? [];
	for (const group of groups) {
		const term = group.toLowerCase();
		if (/^[a-z0-9]+$/i.test(term)) {
			if (term.length >= 3) terms.add(term);
			continue;
		}
		addHanTerms(terms, term);
		if (terms.size >= 72) break;
	}
	return [...terms];
}

function weightedTerms(content: string, terms: string[]): Array<{ term: string; weight: number }> {
	return terms.map((term) => {
		let occurrences = 0;
		let offset = 0;
		while (offset < content.length) {
			const at = content.indexOf(term, offset);
			if (at < 0) break;
			occurrences += 1;
			offset = at + 1;
		}
		return { term, weight: (term.length * term.length) / Math.sqrt(Math.max(occurrences, 1)) };
	});
}

function candidateStarts(content: string, terms: string[], bodySize: number): Set<number> {
	const starts = new Set<number>([0]);
	for (const term of terms) {
		let offset = 0;
		while (offset < content.length && starts.size < 160) {
			const at = content.indexOf(term, offset);
			if (at < 0) break;
			starts.add(
				Math.max(0, Math.min(at - Math.floor(bodySize / 4), content.length - bodySize)),
			);
			offset = at + 1;
		}
	}
	return starts;
}

/** 从长块中选取与问题词面最相关的窗口；无词面证据时稳定回退到开头。 */
export function selectRelevantExcerpt(
	content: string,
	query: string,
	maxChars = RAG_EXCERPT_MAX_CHARS,
): string {
	if (maxChars <= 0) return '';
	const compact = content.replace(/\s+/g, ' ').trim();
	if (compact.length <= maxChars) return compact;
	if (maxChars <= 2) return compact.slice(0, maxChars);
	const lower = compact.toLowerCase();
	const terms = queryTerms(query);
	const bodySize = maxChars - 2;
	const scoredTerms = weightedTerms(lower, terms);
	const starts = candidateStarts(lower, terms, bodySize);
	let bestStart = 0;
	let bestScore = 0;
	for (const start of starts) {
		const window = lower.slice(start, start + bodySize);
		const score = scoredTerms.reduce(
			(total, item) => total + (window.includes(item.term) ? item.weight : 0),
			0,
		);
		if (score > bestScore || (score === bestScore && score > 0 && start > bestStart)) {
			bestScore = score;
			bestStart = start;
		}
	}
	const body = compact.slice(bestStart, bestStart + bodySize);
	return `${bestStart > 0 ? '…' : ''}${body}${bestStart + bodySize < compact.length ? '…' : ''}`;
}

function oneLine(value: string | undefined, maxChars: number): string {
	return (value ?? '').replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

/** 资料编号仅对应本次检索的命中顺序，供模型在回答中标注依据。 */
export function formatKnowledgeContext(hits: HybridHit[], query: string): string {
	if (hits.length === 0) return '';
	const lines = hits.map((hit, index) => {
		const title = oneLine(hit.title, 80);
		const source = oneLine(hit.sourceRef, 80);
		const metadata = [title, source ? `来源：${source}` : ''].filter(Boolean).join('；');
		const excerpt = selectRelevantExcerpt(hit.content, query);
		return `[资料${index + 1}] ${metadata ? `${metadata}：` : ''}${excerpt}`;
	});
	return `【主人知识库参考】（仅供背景，不得编造；引用资料时标注对应编号）\n${lines.join('\n')}`;
}
