<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ApiError, chatApi, type PlanDecisionItem, type PlanDiagnosis, type PlanView } from '@/api/client';
import { todayStr } from '@/composables/useTasks';

const props = defineProps<{ sessionId: string | null }>();
const emit = defineEmits<{ 'session-created': [id: string]; 'tasks-changed': []; error: [error: unknown] }>();

const plans = ref<PlanView[]>([]);
const busy = ref(false);
const busyRuns = ref<Record<string, boolean>>({});
const edits = ref<Record<string, PlanDecisionItem[]>>({});
const editVersions = ref<Record<string, number>>({});
const diagnoses = ref<Record<string, PlanDiagnosis>>({});
const pending = ref<{ runId: string; goal: string; targetDate?: string; sessionId: string | null } | null>(null);
let alive = true;
let poller: ReturnType<typeof setInterval> | undefined;
let pollTicks = 0;

const visible = computed(() => props.sessionId
	? plans.value.filter((plan) => plan.sessionId === props.sessionId)
	: plans.value.filter((plan) => plan.status !== 'rejected'));

function setPlan(plan: PlanView): void {
	const index = plans.value.findIndex((entry) => entry.runId === plan.runId);
	if (index < 0) plans.value.unshift(plan);
	else plans.value[index] = plan;
	if (
		plan.status === 'awaiting_approval' &&
		plan.draft &&
		editVersions.value[plan.runId] !== plan.draftVersion
	) {
		editVersions.value[plan.runId] = plan.draftVersion;
		edits.value[plan.runId] = plan.draft.map((item) => ({
			id: item.id, selected: true, title: item.title,
			priority: item.priority, dueDate: item.dueDate, description: item.description ?? '',
		}));
	}
}

async function refresh(): Promise<void> {
	try {
		const result = await chatApi.listPlans(props.sessionId ?? undefined);
		if (!alive) return;
		plans.value = result;
		for (const plan of result) setPlan(plan);
		for (const plan of result) {
			if ((plan.status === 'generating' || plan.status === 'executing')
				&& (!plan.leaseExpiresAt || Date.parse(plan.leaseExpiresAt) <= Date.now())) {
				void resume(plan.runId, true);
			}
		}
	} catch (error) {
		if (alive && !(error instanceof ApiError && error.status === 404)) emit('error', error);
	}
}

async function start(goal: string, targetDate?: string): Promise<void> {
	const trimmed = goal.trim();
	if (!trimmed || busy.value) return;
	const request = pending.value && pending.value.goal === trimmed && pending.value.targetDate === targetDate && pending.value.sessionId === props.sessionId
		? pending.value
		: { runId: crypto.randomUUID(), goal: trimmed, targetDate, sessionId: props.sessionId };
	pending.value = request;
	busy.value = true;
	try {
		const plan = await chatApi.startPlan({ runId: request.runId, kind: 'goal', goal: trimmed,
			...(request.targetDate ? { targetDate: request.targetDate } : {}),
			...(request.sessionId ? { sessionId: request.sessionId } : {}) });
		if (!alive) return;
		pending.value = null;
		setPlan(plan);
		if (plan.status === 'failed' && (plan.errorCode === 'AI_KEY_REQUIRED' || plan.errorCode === 'AI_KEY_INVALID')) {
			emit('error', new ApiError(plan.errorMessage ?? '请检查 AI Key', plan.errorCode === 'AI_KEY_REQUIRED' ? 402 : 400, plan.errorCode));
		}
		if (!request.sessionId && plan.sessionId) emit('session-created', plan.sessionId);
	} catch (error) {
		if (alive) { emit('error', error); await refresh(); }
	} finally { busy.value = false; }
}

function phaseStats(plan: PlanView): Array<{ title: string; total: number; done: number; missing: number }> {
	const phases = new Map<string, { title: string; total: number; done: number; missing: number }>();
	for (const item of plan.approved ?? []) {
		const key = item.phaseId ?? 'legacy';
		let phase = phases.get(key);
		if (!phase) {
			phase = { title: item.phaseTitle ?? '任务', total: 0, done: 0, missing: 0 };
			phases.set(key, phase);
		}
		phase.total += 1;
		const status = plan.progress?.find((entry) => entry.itemId === item.id);
		if (status?.completed) phase.done += 1;
		if (status?.missing) phase.missing += 1;
	}
	return [...phases.values()];
}

async function decide(plan: PlanView, decision: 'approve' | 'reject'): Promise<void> {
	if (busyRuns.value[plan.runId]) return;
	busyRuns.value = { ...busyRuns.value, [plan.runId]: true };
	try {
		const result = await chatApi.decidePlan(plan.runId, decision,
			decision === 'approve' ? edits.value[plan.runId] : undefined);
		if (alive) {
			setPlan(result);
			if (result.createdTaskIds.length > 0) emit('tasks-changed');
		}
	} catch (error) {
		if (alive) { emit('error', error); await refresh(); }
	} finally {
		const { [plan.runId]: _removed, ...rest } = busyRuns.value;
		busyRuns.value = rest;
	}
}

async function resume(runId: string, automatic = false): Promise<void> {
	if (busyRuns.value[runId]) return;
	busyRuns.value = { ...busyRuns.value, [runId]: true };
	try {
		const result = await chatApi.resumePlan(runId);
		if (alive) {
			setPlan(result);
			if (result.createdTaskIds.length > 0) emit('tasks-changed');
		}
	} catch (error) {
		if (alive && !automatic) emit('error', error);
	} finally {
		const { [runId]: _removed, ...rest } = busyRuns.value;
		busyRuns.value = rest;
	}
}

async function diagnose(runId: string): Promise<void> {
	if (busyRuns.value[runId]) return;
	busyRuns.value = { ...busyRuns.value, [runId]: true };
	try {
		const res = await chatApi.diagnosePlan(runId);
		if (alive) diagnoses.value = { ...diagnoses.value, [runId]: res };
	} catch (error) {
		if (alive) emit('error', error);
	} finally {
		const { [runId]: _removed, ...rest } = busyRuns.value;
		busyRuns.value = rest;
	}
}

async function replan(plan: PlanView): Promise<void> {
	if (busyRuns.value[plan.runId]) return;
	busyRuns.value = { ...busyRuns.value, [plan.runId]: true };
	try {
		const nextPlan = await chatApi.replan(plan.runId, { newRunId: crypto.randomUUID() });
		if (alive) setPlan(nextPlan);
	} catch (error) {
		if (alive) emit('error', error);
	} finally {
		const { [plan.runId]: _removed, ...rest } = busyRuns.value;
		busyRuns.value = rest;
	}
}

defineExpose({ start, refresh });
onMounted(() => {
	void refresh();
	poller = setInterval(() => {
		pollTicks += 1;
		const active = plans.value.some((plan) => plan.status === 'generating' || plan.status === 'executing');
		if (!busy.value && (active || (plans.value.length > 0 && pollTicks % 6 === 0))) void refresh();
	}, 5000);
});
watch(() => props.sessionId, () => { void refresh(); });
onBeforeUnmount(() => { alive = false; if (poller) clearInterval(poller); });
</script>

<template>
	<section v-if="visible.length || busy" class="weekly-plans" aria-label="目标规划">
		<p v-if="busy" class="plan-pending">目标规划处理中…</p>
		<article v-for="plan in visible" :key="plan.runId" class="plan-card">
			<header class="plan-head"><strong>{{ plan.kind === 'weekly_legacy' ? '📅 旧一周计划' : '🎯 目标计划' }} · AI 生成</strong><span>{{ plan.status === 'awaiting_approval' ? '待确认' : plan.status === 'completed' ? '已创建' : plan.status === 'failed' ? '执行失败' : plan.status === 'rejected' ? '已取消' : '进行中' }}</span></header>
			<p class="plan-goal">{{ plan.goal }}</p>
			<p v-if="plan.targetDate" class="plan-goal">目标截止：{{ plan.targetDate }}</p>
			<div v-if="plan.status === 'awaiting_approval' && edits[plan.runId]" class="plan-items">
				<div v-for="(row, index) in edits[plan.runId]" :key="row.id">
					<strong v-if="index === 0 || plan.draft?.[index - 1]?.phaseId !== plan.draft?.[index]?.phaseId" class="plan-phase">{{ plan.draft?.[index]?.phaseTitle ?? '任务' }}</strong>
					<div class="plan-item">
					<input v-model="row.selected" type="checkbox" aria-label="选择任务" />
					<input v-model="row.title" class="plan-title" maxlength="200" aria-label="任务标题" />
					<select v-model="row.priority" aria-label="优先级"><option value="low">低</option><option value="medium">中</option><option value="high">高</option></select>
					<input v-model="row.dueDate" type="date" :min="plan.kind === 'weekly_legacy' ? plan.weekStart ?? undefined : todayStr()" :max="plan.kind === 'weekly_legacy' && plan.weekStart ? new Date(Date.parse(plan.weekStart + 'T00:00:00Z') + 6 * 86400000).toISOString().slice(0, 10) : plan.targetDate ?? undefined" aria-label="任务日期，可留空" />
					<input v-if="plan.kind === 'goal'" v-model="row.description" class="plan-description" maxlength="2000" placeholder="任务说明（可选）" aria-label="任务说明" />
					</div>
				</div>
			</div>
			<div v-if="plan.approved?.length" class="plan-progress">
				<p v-for="phase in phaseStats(plan)" :key="phase.title">{{ phase.title }}：完成 {{ phase.done }} / {{ phase.total }}<span v-if="phase.missing">，{{ phase.missing }} 项任务已删除</span></p>
			</div>
			<div v-if="diagnoses[plan.runId]" class="plan-diag">
				<p>
					进度诊断：{{ Math.round(diagnoses[plan.runId].completionRate * 100) }}% ·
					风险：{{ diagnoses[plan.runId].riskLevel === 'delayed' ? '已延期' : diagnoses[plan.runId].riskLevel === 'at_risk' ? '有延期风险' : '正常推进' }}
					<span v-if="diagnoses[plan.runId].overdueItems">（逾期 {{ diagnoses[plan.runId].overdueItems }} 项）</span>
					<span v-if="diagnoses[plan.runId].blockers.length"> · 阻塞记录 {{ diagnoses[plan.runId].blockers.length }} 条</span>
				</p>
			</div>
			<p v-if="plan.status === 'executing'">已创建 {{ plan.createdTaskIds.length }} / {{ plan.approved?.length ?? 0 }} 项。</p>
			<p v-if="plan.status === 'failed'" class="plan-error">{{ plan.errorMessage || '执行中断，请核对后重试。' }} 已创建 {{ plan.createdTaskIds.length }} 项。</p>
			<div class="plan-actions">
				<template v-if="plan.status === 'awaiting_approval'"><button type="button" :disabled="!!busyRuns[plan.runId]" @click="decide(plan, 'approve')">确认创建</button><button type="button" :disabled="!!busyRuns[plan.runId]" @click="decide(plan, 'reject')">取消计划</button></template>
				<button v-if="plan.status === 'failed'" type="button" :disabled="!!busyRuns[plan.runId]" @click="resume(plan.runId)">{{ plan.approved ? '重试剩余步骤' : '重新生成草稿' }}</button>
				<button v-if="plan.status === 'completed'" type="button" :disabled="!!busyRuns[plan.runId]" @click="diagnose(plan.runId)">进度诊断</button>
				<button v-if="plan.status === 'completed'" type="button" :disabled="!!busyRuns[plan.runId]" @click="replan(plan)">动态重排剩余任务</button>
			</div>
		</article>
	</section>
</template>

<style scoped>
.weekly-plans { display: grid; gap: 10px; margin: 10px 0 18px; }
.plan-card { border: 1px solid #e7d7ad; border-radius: 12px; background: #fffdf5; padding: 12px; color: #28231d; }
.plan-head { display: flex; justify-content: space-between; gap: 8px; }
.plan-head span { color: #806520; font-size: 12px; }
.plan-goal { margin: 8px 0; font-size: 13px; }
.plan-items { display: grid; gap: 6px; }
.plan-item { display: grid; grid-template-columns: auto minmax(70px,1fr) 54px 126px; gap: 5px; align-items: center; }
.plan-item input,.plan-item select { min-width: 0; border: 1px solid #d4c89e; border-radius: 5px; padding: 5px; background: white; }
.plan-actions { display: flex; gap: 8px; margin-top: 10px; }
.plan-actions button { border: 1px solid #b99950; border-radius: 6px; background: #fff1c4; padding: 6px 9px; cursor: pointer; }
.plan-actions button:disabled { opacity: .5; cursor: default; }
.plan-pending,.plan-error { font-size: 12px; color: #944b24; }
</style>
