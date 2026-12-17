import type { NextFunction, Request, Response } from 'express';
import { todayBeijing } from './beijing.js';
import { getDatabaseUrl, withRetry } from './db.js';
import { env } from './env.js';

export type SignalKind =
	| 'json_parse_error'
	| 'tool_ok'
	| 'tool_fail'
	| 'idempotency_hit'
	| 'content_security_degraded';

interface RouteStats {
	count: number;
	errors: number;
	status5xx: number;
	latenciesMs: number[];
}

const MAX_LATENCY_SAMPLES = 500;
const MAX_TRACKED_ROUTES = 128;
const ALERT_COOLDOWN_MS = 5 * 60 * 1000;

const routeMap = new Map<string, RouteStats>();
const alertLastSent = new Map<string, number>();
const counters: Record<SignalKind, number> = {
	json_parse_error: 0,
	tool_ok: 0,
	tool_fail: 0,
	idempotency_hit: 0,
	content_security_degraded: 0,
};

let lastBackupAt: string | null = null;
let lastBackupStatus: 'ok' | 'failed' | 'unknown' = 'unknown';

function normalizeRoute(req: Request): string {
	const matchedPath = typeof req.route?.path === 'string' ? req.route.path : undefined;
	if (matchedPath) {
		return `${req.baseUrl || ''}${matchedPath === '/' ? '' : matchedPath}` || '/';
	}
	return 'UNMATCHED';
}

function percentile(sorted: number[], p: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return Math.round(sorted[idx]);
}

export function recordHttpSample(route: string, status: number, durationMs: number): void {
	let entry = routeMap.get(route);
	if (!entry) {
		if (routeMap.size >= MAX_TRACKED_ROUTES) {
			const oldest = routeMap.keys().next().value;
			if (oldest !== undefined) routeMap.delete(oldest);
		}
		entry = { count: 0, errors: 0, status5xx: 0, latenciesMs: [] };
		routeMap.set(route, entry);
	}
	entry.count += 1;
	if (status >= 400) entry.errors += 1;
	if (status >= 500) entry.status5xx += 1;
	entry.latenciesMs.push(Math.max(0, Math.round(durationMs)));
	if (entry.latenciesMs.length > MAX_LATENCY_SAMPLES) {
		entry.latenciesMs.shift();
	}
}

export function recordAiSignal(kind: SignalKind): void {
	counters[kind] += 1;
}

export function recordBackupStatus(
	status: 'ok' | 'failed',
	timestamp = new Date().toISOString(),
): void {
	lastBackupStatus = status;
	lastBackupAt = timestamp;
}

export function sendOpsAlert(event: string, detail: Record<string, unknown>): void {
	const sanitized = {
		event,
		timestamp: new Date().toISOString(),
		service: 'todo-app-backend',
		detail,
	};
	console.warn('[ops-alert]', JSON.stringify(sanitized));
	const webhook = process.env.ALERT_WEBHOOK_URL;
	if (!webhook) return;
	const now = Date.now();
	const prev = alertLastSent.get(event) ?? 0;
	if (now - prev < ALERT_COOLDOWN_MS) return;
	alertLastSent.set(event, now);
	void fetch(webhook, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(sanitized),
		signal: AbortSignal.timeout(3_000),
	}).catch((err) => {
		console.error(
			'[ops-alert] webhook delivery failed:',
			err instanceof Error ? err.message : String(err),
		);
	});
}

export function httpMetricsMiddleware() {
	return (req: Request, res: Response, next: NextFunction): void => {
		const started = performance.now();
		res.on('finish', () => {
			const durationMs = performance.now() - started;
			const route = normalizeRoute(req);
			recordHttpSample(route, res.statusCode, durationMs);
			if (res.statusCode >= 500) {
				console.error(
					'[http] 5xx route=%s method=%s status=%d durationMs=%d',
					route,
					req.method,
					res.statusCode,
					Math.round(durationMs),
				);
			}
		});
		next();
	};
}

export interface OperationalMetrics {
	generatedAt: string;
	http: {
		totalRequests: number;
		successRate: number;
		errorRequests: number;
		status5xx: number;
		p50Ms: number;
		p95Ms: number;
		routes: Array<{
			route: string;
			count: number;
			errors: number;
			status5xx: number;
			p50Ms: number;
			p95Ms: number;
		}>;
	};
	signals: Record<SignalKind, number> & { agentToolSuccessRate: number | null };
	database: {
		configured: boolean;
		healthy: boolean | null;
	};
	aiLedger: {
		todayDay: string;
		callsToday: number;
		failedCallsToday: number;
		failureRateToday: number | null;
		costFenToday: number;
		sharedCostFenMonth: number;
	} | null;
	retention: {
		totalUsers: number;
		active7dUsers: number;
		active30dUsers: number;
	} | null;
	backup: {
		status: 'ok' | 'failed' | 'unknown';
		lastBackupAt: string | null;
	};
}

export async function collectOperationalMetrics(): Promise<OperationalMetrics> {
	let totalRequests = 0;
	let errorRequests = 0;
	let status5xx = 0;
	const allLatencies: number[] = [];
	const routes: OperationalMetrics['http']['routes'] = [];

	for (const [route, stats] of routeMap.entries()) {
		totalRequests += stats.count;
		errorRequests += stats.errors;
		status5xx += stats.status5xx;
		allLatencies.push(...stats.latenciesMs);
		const sorted = [...stats.latenciesMs].sort((a, b) => a - b);
		routes.push({
			route,
			count: stats.count,
			errors: stats.errors,
			status5xx: stats.status5xx,
			p50Ms: percentile(sorted, 50),
			p95Ms: percentile(sorted, 95),
		});
	}
	routes.sort((a, b) => b.count - a.count);
	allLatencies.sort((a, b) => a - b);

	const toolTotal = counters.tool_ok + counters.tool_fail;
	const agentToolSuccessRate =
		toolTotal > 0 ? Number((counters.tool_ok / toolTotal).toFixed(4)) : null;

	const hasDb = Boolean(getDatabaseUrl()) && env.REPO_MODE !== 'json';
	let dbHealthy: boolean | null = null;
	let aiLedger: OperationalMetrics['aiLedger'] = null;
	let retention: OperationalMetrics['retention'] = null;

	if (hasDb) {
		try {
			const today = todayBeijing();
			const dayStartIso = `${today}T00:00:00+08:00`;
			const monthStartIso = `${today.slice(0, 7)}-01T00:00:00+08:00`;
			await withRetry((sql) => sql`SELECT 1 AS ok`);
			dbHealthy = true;

			const [ledgerRows, userRows] = await Promise.all([
				withRetry(
					(sql) => sql`
					SELECT
						count(*) FILTER (WHERE created_at >= ${dayStartIso}::timestamptz)::int AS calls_today,
						count(*) FILTER (WHERE created_at >= ${dayStartIso}::timestamptz AND status = 'failed')::int AS failed_today,
						coalesce(sum(cost_micros) FILTER (WHERE created_at >= ${dayStartIso}::timestamptz), 0)::bigint AS cost_today,
						coalesce(sum(cost_micros) FILTER (WHERE created_at >= ${monthStartIso}::timestamptz AND used_shared_key = true), 0)::bigint AS shared_month
					FROM ai_usage_ledger`,
				) as Promise<Array<Record<string, unknown>>>,
				withRetry(
					(sql) => sql`
					SELECT
						(SELECT count(*)::int FROM users WHERE id <> '00000000-0000-0000-0000-000000000001') AS total_users,
						(SELECT count(DISTINCT user_id)::int FROM chat_sessions WHERE last_active_at >= now() - interval '7 days') AS active_7d,
						(SELECT count(DISTINCT user_id)::int FROM chat_sessions WHERE last_active_at >= now() - interval '30 days') AS active_30d`,
				) as Promise<Array<Record<string, unknown>>>,
			]);

			const lr = ledgerRows[0] ?? {};
			const callsToday = Number(lr.calls_today ?? 0);
			const failedCallsToday = Number(lr.failed_today ?? 0);
			aiLedger = {
				todayDay: today,
				callsToday,
				failedCallsToday,
				failureRateToday:
					callsToday > 0 ? Number((failedCallsToday / callsToday).toFixed(4)) : null,
				costFenToday: Math.round(Number(lr.cost_today ?? 0) / 10_000),
				sharedCostFenMonth: Math.round(Number(lr.shared_month ?? 0) / 10_000),
			};

			const ur = userRows[0] ?? {};
			retention = {
				totalUsers: Number(ur.total_users ?? 0),
				active7dUsers: Number(ur.active_7d ?? 0),
				active30dUsers: Number(ur.active_30d ?? 0),
			};
		} catch {
			dbHealthy = false;
		}
	}

	return {
		generatedAt: new Date().toISOString(),
		http: {
			totalRequests,
			successRate:
				totalRequests > 0
					? Number(((totalRequests - errorRequests) / totalRequests).toFixed(4))
					: 1,
			errorRequests,
			status5xx,
			p50Ms: percentile(allLatencies, 50),
			p95Ms: percentile(allLatencies, 95),
			routes: routes.slice(0, 30),
		},
		signals: {
			...counters,
			agentToolSuccessRate,
		},
		database: {
			configured: hasDb,
			healthy: dbHealthy,
		},
		aiLedger,
		retention,
		backup: {
			status: lastBackupStatus,
			lastBackupAt,
		},
	};
}

export function resetObservabilityForTests(): void {
	routeMap.clear();
	alertLastSent.clear();
	for (const key of Object.keys(counters) as SignalKind[]) {
		counters[key] = 0;
	}
	lastBackupAt = null;
	lastBackupStatus = 'unknown';
}
