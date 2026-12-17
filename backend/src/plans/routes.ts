import { createHash } from 'node:crypto';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { authorizeAiCall, estimateAiCostFromTexts, recordAiUsage } from '../ai/quota.js';
import { getDefaultTextModel } from '../ai/client.js';
import { readBody } from '../http.js';
import { diagnosePlanRun, replanRemainingPlan } from '../execution-assistant.js';
import type { TodoRepo } from '../repo.js';
import { PlanService, type DecisionItemInput } from './service.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function userId(req: Request): string {
	return (req as unknown as { userId: string }).userId;
}
function runId(req: Request): string {
	return req.params.runId as string;
}

/** 三级计划开关：查询 / 存量执行 / 新建 独立可控，关闭新建时历史计划依然可查可执行 */
export function canQueryPlans(): boolean {
	if (process.env.AI_PLAN_QUERY === 'off') return false;
	if (process.env.AI_PLAN_QUERY === 'on') return true;
	return process.env.AI_WEEK_PLAN === 'on' || process.env.AI_GOAL_PLAN === 'on';
}

export function canExecutePlans(): boolean {
	if (process.env.AI_PLAN_EXECUTE === 'off') return false;
	if (process.env.AI_PLAN_EXECUTE === 'on') return true;
	return process.env.AI_WEEK_PLAN === 'on' || process.env.AI_GOAL_PLAN === 'on';
}

export function canCreatePlan(kind: 'goal' | 'weekly_legacy'): {
	ok: boolean;
	status?: number;
	code?: string;
	error?: string;
} {
	if (process.env.AI_PLAN_CREATE === 'off') {
		return {
			ok: false,
			status: 503,
			code: 'PLAN_CREATE_PAUSED',
			error: '新计划创建已暂停，历史计划查询和普通待办仍可正常使用',
		};
	}
	const enabled =
		kind === 'goal' ? process.env.AI_GOAL_PLAN === 'on' : process.env.AI_WEEK_PLAN === 'on';
	if (!enabled) {
		return { ok: false, status: 404, error: 'Not found' };
	}
	return { ok: true };
}

export function createPlanRouter(todo: TodoRepo): Router {
	const router = Router();
	let service: PlanService | undefined;
	const plans = () => (service ??= new PlanService(todo));
	router.post('/', async (req: Request, res: Response, next: NextFunction) => {
		try {
			const body = readBody(req);
			if (body.kind !== undefined && body.kind !== 'goal' && body.kind !== 'weekly_legacy')
				return res.status(400).json({ error: 'kind 必须是 goal 或 weekly_legacy' });
			const kind = body.kind === 'goal' ? 'goal' : 'weekly_legacy';
			const gate = canCreatePlan(kind);
			if (!gate.ok) {
				return res.status(gate.status ?? 404).json({
					error: gate.error ?? 'Not found',
					...(gate.code ? { code: gate.code } : {}),
				});
			}
			const uid = userId(req);
			const rid = typeof body.runId === 'string' ? body.runId : '';
			// 幂等重放先于配额校验：重复提交同一 runId 时直接返回已有结果而不消耗新配额
			if (UUID_RE.test(rid)) {
				const existing = await plans().plans.get(uid, rid);
				if (existing) {
					const goalTrimmed = typeof body.goal === 'string' ? body.goal.trim() : '';
					const modelId = (body.model as string | undefined) ?? getDefaultTextModel();
					const reqHash = createHash('sha256')
						.update(
							JSON.stringify(
								kind === 'goal'
									? {
											kind,
											goal: goalTrimmed,
											model: modelId,
											targetDate: body.targetDate ?? null,
											sessionId: body.sessionId ?? null,
										}
									: {
											goal: goalTrimmed,
											model: modelId,
											sessionId: body.sessionId ?? null,
										},
							),
						)
						.digest('hex');
					if (existing.requestHash !== reqHash) {
						return res.status(409).json({
							error: '相同计划 ID 携带了不同内容',
							code: 'RUN_ID_CONFLICT',
						});
					}
					const view = await plans().plans.view(existing);
					return res.json({ ...view, aiGenerated: view.status !== 'failed' });
				}
			}

			const auth = await authorizeAiCall(todo, uid, 'plan');
			const modelId = (body.model as string | undefined) ?? getDefaultTextModel();
			const started = Date.now();
			let result: Awaited<ReturnType<PlanService['start']>>;
			try {
				result = await plans().start(uid, {
					runId: body.runId as string,
					goal: body.goal as string,
					kind,
					...(body.targetDate !== undefined
						? { targetDate: body.targetDate as string }
						: {}),
					...(body.sessionId !== undefined
						? { sessionId: body.sessionId as string }
						: {}),
					...(body.model !== undefined ? { model: body.model as string } : {}),
				});
			} catch (err) {
				await recordAiUsage({
					userId: uid,
					feature: 'plan',
					model: modelId,
					usedSharedKey: auth.usedSharedKey,
					reservationId: auth.reservationId,
					latencyMs: Date.now() - started,
					status: 'failed',
					errorCode: (err as { code?: string })?.code,
				});
				throw err;
			}
			const usageEst = estimateAiCostFromTexts(
				String(body.goal ?? ''),
				JSON.stringify(result.draft ?? []),
			);
			await recordAiUsage({
				userId: uid,
				feature: 'plan',
				model: modelId,
				usedSharedKey: auth.usedSharedKey,
				reservationId: auth.reservationId,
				tokensIn: usageEst.tokensIn,
				tokensOut: usageEst.tokensOut,
				latencyMs: Date.now() - started,
				status: result.status === 'failed' ? 'failed' : 'ok',
				errorCode: result.errorCode ?? undefined,
			});
			res.json({ ...result, aiGenerated: result.status !== 'failed' });
		} catch (error) {
			next(error);
		}
	});
	router.get('/', async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!canQueryPlans()) return res.status(404).json({ error: 'Not found' });
			res.json(
				await plans().list(
					userId(req),
					typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined,
				),
			);
		} catch (error) {
			next(error);
		}
	});
	router.get('/:runId/diagnosis', async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!canQueryPlans()) return res.status(404).json({ error: 'Not found' });
			res.json(await diagnosePlanRun(todo, userId(req), runId(req)));
		} catch (error) {
			next(error);
		}
	});
	router.post('/:runId/replan', async (req: Request, res: Response, next: NextFunction) => {
		try {
			const gate = canCreatePlan('goal');
			if (!gate.ok) {
				return res.status(gate.status ?? 404).json({
					error: gate.error ?? 'Not found',
					...(gate.code ? { code: gate.code } : {}),
				});
			}
			const uid = userId(req);
			const rid = runId(req);
			const body = readBody(req);
			const newRunId = typeof body.newRunId === 'string' ? body.newRunId : '';
			if (!UUID_RE.test(rid)) return res.status(404).json({ error: '计划不存在' });
			if (!UUID_RE.test(newRunId)) {
				return res.status(400).json({ error: 'newRunId 必须是 UUID' });
			}
			// 先验证原计划存在与重放检查，不消耗配额
			const baseRun = await plans().plans.get(uid, rid);
			if (!baseRun) return res.status(404).json({ error: '计划不存在' });
			const existingReplan = await plans().plans.get(uid, newRunId);
			if (existingReplan) {
				const view = await plans().plans.view(existingReplan);
				return res.json({ ...view, aiGenerated: view.status !== 'failed' });
			}

			const auth = await authorizeAiCall(todo, uid, 'replan');
			const modelId =
				(typeof body.model === 'string' ? body.model : undefined) ?? getDefaultTextModel();
			const started = Date.now();
			let result: Awaited<ReturnType<typeof replanRemainingPlan>>;
			try {
				result = await replanRemainingPlan(todo, uid, rid, {
					newRunId,
					reason: typeof body.reason === 'string' ? body.reason : undefined,
					targetDate: typeof body.targetDate === 'string' ? body.targetDate : undefined,
					model: typeof body.model === 'string' ? body.model : undefined,
				});
			} catch (err) {
				await recordAiUsage({
					userId: uid,
					feature: 'replan',
					model: modelId,
					usedSharedKey: auth.usedSharedKey,
					reservationId: auth.reservationId,
					latencyMs: Date.now() - started,
					status: 'failed',
					errorCode: (err as { code?: string })?.code,
				});
				throw err;
			}
			const usageEst = estimateAiCostFromTexts(
				`${baseRun.goal} ${typeof body.reason === 'string' ? body.reason : ''}`,
				JSON.stringify(result.draft ?? []),
			);
			await recordAiUsage({
				userId: uid,
				feature: 'replan',
				model: modelId,
				usedSharedKey: auth.usedSharedKey,
				reservationId: auth.reservationId,
				tokensIn: usageEst.tokensIn,
				tokensOut: usageEst.tokensOut,
				latencyMs: Date.now() - started,
				status: result.status === 'failed' ? 'failed' : 'ok',
				errorCode: result.errorCode ?? undefined,
			});
			res.json({ ...result, aiGenerated: result.status !== 'failed' });
		} catch (error) {
			next(error);
		}
	});
	router.get('/:runId', async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!canQueryPlans()) return res.status(404).json({ error: 'Not found' });
			res.json(await plans().get(userId(req), runId(req)));
		} catch (error) {
			next(error);
		}
	});
	router.post('/:runId/decision', async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!canExecutePlans()) return res.status(404).json({ error: 'Not found' });
			const body = readBody(req);
			res.json(
				await plans().decide(
					userId(req),
					runId(req),
					body.decision as 'approve' | 'reject',
					body.items as DecisionItemInput[] | undefined,
				),
			);
		} catch (error) {
			next(error);
		}
	});
	router.post('/:runId/resume', async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!canExecutePlans()) return res.status(404).json({ error: 'Not found' });
			res.json(await plans().resume(userId(req), runId(req)));
		} catch (error) {
			next(error);
		}
	});
	return router;
}
