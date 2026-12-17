import { createHash, randomUUID } from 'node:crypto';
import { Command } from '@langchain/langgraph';
import { getDefaultTextModel, getTextModelOptions } from '../ai/client.js';
import { todayBeijing } from '../beijing.js';
import type { TodoRepo } from '../repo.js';
import { checkDescription, checkDueDate, checkPriority, checkTitle } from '../validate.js';
import { addDays, createPlanGraph, type PlanGraphOptions, type PlanGraphState } from './graph.js';
import { PlanRepo } from './repo.js';
import type { ApprovedPlanItem, PlanItem, PlanRun, PlanView } from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function bad(message: string, status = 400, code?: string): Error {
	return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

export interface StartPlanInput {
	runId: string;
	goal: string;
	kind?: 'goal' | 'weekly_legacy';
	targetDate?: string;
	sessionId?: string;
	model?: string;
}

export interface DecisionItemInput {
	id: string;
	selected: boolean;
	title: string;
	priority: string;
	dueDate?: string | null;
	description?: string;
}

export class PlanService {
	constructor(
		private readonly todo: TodoRepo,
		readonly plans = new PlanRepo(),
		private readonly graphOptions: PlanGraphOptions = {},
	) {}

	private async owned(userId: string, runId: string): Promise<PlanRun> {
		if (!UUID_RE.test(runId)) throw bad('计划不存在', 404);
		const run = await this.plans.get(userId, runId);
		if (!run) throw bad('计划不存在', 404);
		return run;
	}

	async start(userId: string, input: StartPlanInput): Promise<PlanView> {
		if (!UUID_RE.test(input.runId)) throw bad('runId 必须是 UUID');
		if (input.sessionId !== undefined && !UUID_RE.test(input.sessionId))
			throw bad('sessionId 必须是 UUID');
		const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
		if (!goal || goal.length > 2000) throw bad('goal 必须是 1 到 2000 字符');
		const kind = input.kind ?? 'weekly_legacy';
		if (kind !== 'goal' && kind !== 'weekly_legacy') throw bad('kind 无效');
		if (input.targetDate !== undefined && (kind !== 'goal' || checkDueDate(input.targetDate)))
			throw bad('targetDate 必须是真实日期，且只用于目标规划');
		if (input.targetDate && input.targetDate < todayBeijing())
			throw bad('targetDate 不能早于今天');
		const model = input.model ?? getDefaultTextModel();
		if (!getTextModelOptions().includes(model)) throw bad('model 不在白名单中');
		const requestHash = createHash('sha256')
			.update(
				JSON.stringify(
					kind === 'goal'
						? {
								kind,
								goal,
								model,
								targetDate: input.targetDate ?? null,
								sessionId: input.sessionId ?? null,
							}
						: { goal, model, sessionId: input.sessionId ?? null },
				),
			)
			.digest('hex');
		const run = await this.plans.create({
			runId: input.runId,
			userId,
			goal,
			model,
			requestHash,
			kind,
			...(input.targetDate ? { targetDate: input.targetDate } : {}),
			...(input.sessionId ? { sessionId: input.sessionId } : {}),
			...(kind === 'weekly_legacy' ? { weekStart: todayBeijing() } : {}),
		});
		if (run.status === 'generating') {
			const token = await this.plans.claim(run.id, ['generating']);
			if (token) return this.execute(userId, run.id, token);
		}
		return this.plans.view(run);
	}

	async get(userId: string, runId: string): Promise<PlanView> {
		return this.plans.view(await this.owned(userId, runId));
	}

	async list(userId: string, sessionId?: string): Promise<PlanView[]> {
		if (sessionId !== undefined && !UUID_RE.test(sessionId)) throw bad('sessionId 必须是 UUID');
		const runs = await this.plans.list(userId, sessionId);
		return this.plans.views(runs);
	}

	private approvedItems(
		draft: PlanItem[],
		items: DecisionItemInput[],
		run: PlanRun,
	): ApprovedPlanItem[] {
		if (!Array.isArray(items) || items.length !== draft.length || items.length > 20)
			throw bad('审核条目数量与草稿不一致');
		const originals = new Map(draft.map((item) => [item.id, item]));
		const seen = new Set<string>();
		const approved: ApprovedPlanItem[] = [];
		for (const entry of items) {
			if (!entry || typeof entry.id !== 'string' || seen.has(entry.id))
				throw bad('审核条目 ID 重复或无效');
			seen.add(entry.id);
			const original = originals.get(entry.id);
			if (!original || typeof entry.selected !== 'boolean') throw bad('审核条目与草稿不一致');
			if (!entry.selected) continue;
			approved.push(this.approvedItem(entry, original, run));
		}
		if (approved.length === 0) throw bad('至少选择一项任务');
		return approved;
	}

	private approvedItem(
		entry: DecisionItemInput,
		original: PlanItem,
		run: PlanRun,
	): ApprovedPlanItem {
		const date = entry.dueDate || undefined;
		const issue =
			checkTitle(entry.title) ??
			checkPriority(entry.priority) ??
			(date ? checkDueDate(date) : null) ??
			(run.kind === 'goal' && entry.description !== undefined
				? checkDescription(entry.description)
				: null);
		if (issue) throw bad(issue);
		if (
			run.kind === 'weekly_legacy' &&
			(!date || !run.weekStart || date < run.weekStart || date > addDays(run.weekStart, 6))
		)
			throw bad('日期必须在本次计划的七天内');
		if (
			run.kind === 'goal' &&
			date &&
			(date < todayBeijing() || (run.targetDate && date > run.targetDate))
		)
			throw bad('任务日期不能早于今天或晚于目标截止日期');
		if (run.kind === 'goal' && (!original.phaseId || !original.phaseTitle))
			throw bad('目标计划的阶段信息缺失');
		const description =
			run.kind === 'goal'
				? entry.description === undefined
					? original.description
					: entry.description.trim()
				: original.description;
		return {
			id: entry.id,
			taskId: randomUUID(),
			title: entry.title.trim(),
			priority: entry.priority as ApprovedPlanItem['priority'],
			...(date ? { dueDate: date } : {}),
			...(run.kind === 'goal'
				? { phaseId: original.phaseId, phaseTitle: original.phaseTitle }
				: {}),
			...(description ? { description } : {}),
		};
	}

	async decide(
		userId: string,
		runId: string,
		decision: 'approve' | 'reject',
		items?: DecisionItemInput[],
	): Promise<PlanView> {
		const run = await this.owned(userId, runId);
		if (decision !== 'approve' && decision !== 'reject')
			throw bad('decision 必须是 approve 或 reject');
		if (run.status !== 'awaiting_approval' || !run.draft)
			throw bad('计划尚不能审核或已经审核', 409, 'PLAN_ALREADY_DECIDED');
		const approved =
			decision === 'approve' ? this.approvedItems(run.draft, items ?? [], run) : undefined;
		const token = await this.plans.decide(userId, runId, decision, approved);
		return token ? this.execute(userId, runId, token) : this.get(userId, runId);
	}

	async resume(userId: string, runId: string): Promise<PlanView> {
		const run = await this.owned(userId, runId);
		if (
			run.status === 'completed' ||
			run.status === 'rejected' ||
			run.status === 'awaiting_approval'
		)
			return this.plans.view(run);
		const claimable =
			run.status === 'failed' ||
			run.leaseToken === null ||
			(run.leaseExpiresAt?.getTime() ?? 0) < Date.now();
		if (!claimable) throw bad('计划仍在执行中', 409, 'RUN_IN_PROGRESS');
		const token = await this.plans.claim(runId, [run.status], run.status === 'failed');
		if (!token) throw bad('计划仍在执行中', 409, 'RUN_IN_PROGRESS');
		return this.execute(userId, runId, token);
	}

	private async execute(userId: string, runId: string, token: string): Promise<PlanView> {
		let active = true;
		const heartbeat = setInterval(() => {
			if (active) void this.plans.renew(runId, token).catch(() => undefined);
		}, 20_000);
		heartbeat.unref();
		try {
			await this.advance(userId, runId, token);
		} catch (error) {
			const code =
				typeof (error as { code?: unknown })?.code === 'string'
					? (error as { code: string }).code
					: 'PLAN_EXECUTION_FAILED';
			await this.plans.markFailed(
				runId,
				token,
				code,
				error instanceof Error ? error.message : String(error),
			);
		} finally {
			active = false;
			clearInterval(heartbeat);
			await this.plans.release(runId, token);
		}
		return this.get(userId, runId);
	}

	private async advance(userId: string, runId: string, token: string): Promise<void> {
		const run = await this.owned(userId, runId);
		const graph = createPlanGraph(this.todo, this.plans, token, this.graphOptions);
		const config = {
			configurable: { thread_id: runId },
			durability: 'sync' as const,
			signal: AbortSignal.timeout(240_000),
		};
		const snapshot = await graph.getState(config);
		const state = snapshot.values as Partial<PlanGraphState>;
		if (run.approved) {
			if (snapshot.next.includes('approval'))
				await graph.invoke(new Command({ resume: run.approved }), config);
			else if (snapshot.next.length > 0) await graph.invoke(null, config);
			const after = await graph.getState(config);
			if (after.next.length === 0) await this.plans.markCompleted(runId, token);
			return;
		}
		if (state.draft && snapshot.next.includes('approval')) {
			await this.plans.markDraft(runId, token, state.draft);
			return;
		}
		if (snapshot.next.length > 0) await graph.invoke(null, config);
		else
			await graph.invoke(
				{
					runId,
					userId,
					goal: run.goal,
					model: run.model,
					weekStart: run.weekStart ?? todayBeijing(),
					kind: run.kind,
					targetDate: run.targetDate ?? undefined,
					taskContext: '',
					constraintContext: '',
					trajectoryContext: '',
					kbContext: '',
					draft: [],
					approved: [],
					cursor: 0,
				},
				config,
			);
		const after = await graph.getState(config);
		const generated = after.values as Partial<PlanGraphState>;
		if (generated.draft?.length && after.next.includes('approval')) {
			await this.plans.markDraft(runId, token, generated.draft);
		}
	}
}
