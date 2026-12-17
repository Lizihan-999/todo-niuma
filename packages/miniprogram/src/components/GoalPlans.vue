<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { ApiError, chatApi, newClientTurnId, type PlanDecisionItem, type PlanDiagnosis, type PlanView } from '@todo/api-core';
import { todayStr, useTasks } from '@/composables/useTasks';

const props = defineProps<{ sessionId: string | null }>();
const emit = defineEmits<{ error: [error: unknown]; sessionCreated: [id: string]; tasksChanged: [] }>();
const { fetchTasks } = useTasks();
const plans = ref<PlanView[]>([]);
const edits = ref<Record<string, PlanDecisionItem[]>>({});
const editVersions = ref<Record<string, number>>({});
const diagnoses = ref<Record<string, PlanDiagnosis>>({});
const busy = ref(false);
const busyRuns = ref<Record<string, boolean>>({});
const targetDate = ref('');
const pending = ref<{ runId: string; goal: string; date: string; sessionId: string | null } | null>(null);

const visible = computed(() =>
  props.sessionId
    ? plans.value.filter((p) => p.sessionId === props.sessionId)
    : plans.value.filter((p) => p.status !== 'rejected'),
);

function accept(plan: PlanView): void {
  const index = plans.value.findIndex((item) => item.runId === plan.runId);
  if (index < 0) plans.value.unshift(plan);
  else plans.value[index] = plan;
  if (plan.status === 'awaiting_approval' && plan.draft && editVersions.value[plan.runId] !== plan.draftVersion) {
    editVersions.value[plan.runId] = plan.draftVersion;
    edits.value[plan.runId] = plan.draft.map((item) => ({
      id: item.id, selected: true, title: item.title, priority: item.priority,
      dueDate: item.dueDate ?? '', description: item.description ?? '',
    }));
  }
}

async function refresh(): Promise<void> {
  try {
    const list = await chatApi.listPlans(props.sessionId ?? undefined);
    plans.value = [];
    for (const plan of list) accept(plan);
    for (const plan of list) {
      if ((plan.status === 'generating' || plan.status === 'executing') &&
          (!plan.leaseExpiresAt || Date.parse(plan.leaseExpiresAt) <= Date.now())) {
        await resume(plan.runId, true);
      }
    }
  } catch (error) { emit('error', error); }
}

async function start(goal: string): Promise<void> {
  const trimmed = goal.trim();
  if (!trimmed || busy.value) return;
  const request = pending.value?.goal === trimmed && pending.value.date === targetDate.value && pending.value.sessionId === props.sessionId
    ? pending.value : { runId: newClientTurnId(), goal: trimmed, date: targetDate.value, sessionId: props.sessionId };
  pending.value = request;
  busy.value = true;
  try {
    const plan = await chatApi.startPlan({ kind: 'goal', runId: request.runId, goal: trimmed,
      ...(request.date ? { targetDate: request.date } : {}),
      ...(request.sessionId ? { sessionId: request.sessionId } : {}) });
    accept(plan);
    pending.value = null;
    if (plan.status === 'failed' && (plan.errorCode === 'AI_KEY_REQUIRED' || plan.errorCode === 'AI_KEY_INVALID')) {
      emit('error', new ApiError(plan.errorMessage ?? '请检查 AI Key', plan.errorCode === 'AI_KEY_REQUIRED' ? 402 : 400, plan.errorCode));
    }
    if (!request.sessionId && plan.sessionId) emit('sessionCreated', plan.sessionId);
  } catch (error) { emit('error', error); }
  finally { busy.value = false; }
}

async function decide(plan: PlanView, decision: 'approve' | 'reject'): Promise<void> {
  if (busyRuns.value[plan.runId]) return;
  busyRuns.value = { ...busyRuns.value, [plan.runId]: true };
  try {
    const result = await chatApi.decidePlan(plan.runId, decision, decision === 'approve' ? edits.value[plan.runId] : undefined);
    accept(result);
    if (result.createdTaskIds.length > 0) {
      emit('tasksChanged');
      void fetchTasks().catch(() => {});
    }
  }
  catch (error) { emit('error', error); }
  finally {
    const { [plan.runId]: _removed, ...rest } = busyRuns.value;
    busyRuns.value = rest;
  }
}

async function resume(runId: string, silent = false): Promise<void> {
  if (busyRuns.value[runId]) return;
  busyRuns.value = { ...busyRuns.value, [runId]: true };
  try {
    const result = await chatApi.resumePlan(runId);
    accept(result);
    if (result.createdTaskIds.length > 0) {
      emit('tasksChanged');
      void fetchTasks().catch(() => {});
    }
  }
  catch (error) { if (!silent) emit('error', error); }
  finally {
    const { [runId]: _removed, ...rest } = busyRuns.value;
    busyRuns.value = rest;
  }
}

async function diagnose(runId: string): Promise<void> {
  if (busyRuns.value[runId]) return;
  busyRuns.value = { ...busyRuns.value, [runId]: true };
  try { diagnoses.value = { ...diagnoses.value, [runId]: await chatApi.diagnosePlan(runId) }; }
  catch (error) { emit('error', error); }
  finally {
    const { [runId]: _removed, ...rest } = busyRuns.value;
    busyRuns.value = rest;
  }
}

async function replan(plan: PlanView): Promise<void> {
  if (busyRuns.value[plan.runId]) return;
  busyRuns.value = { ...busyRuns.value, [plan.runId]: true };
  try { accept(await chatApi.replan(plan.runId, { newRunId: newClientTurnId() })); }
  catch (error) { emit('error', error); }
  finally {
    const { [plan.runId]: _removed, ...rest } = busyRuns.value;
    busyRuns.value = rest;
  }
}

function phaseProgress(plan: PlanView): Array<{ title: string; done: number; total: number; missing: number }> {
  const phases = new Map<string, { title: string; done: number; total: number; missing: number }>();
  for (const item of plan.approved ?? []) {
    const key = item.phaseId ?? 'legacy';
    let phase = phases.get(key);
    if (!phase) { phase = { title: item.phaseTitle ?? '任务', done: 0, total: 0, missing: 0 }; phases.set(key, phase); }
    phase.total += 1;
    const effect = plan.progress?.find((row) => row.itemId === item.id);
    if (effect?.completed) phase.done += 1;
    if (effect?.missing) phase.missing += 1;
  }
  return [...phases.values()];
}

function updateDate(runId: string, index: number, value: string): void {
  const item = edits.value[runId]?.[index];
  if (item) item.dueDate = value;
}
function eventValue(event: unknown): string {
  return String((event as { detail?: { value?: unknown } }).detail?.value ?? '');
}
function setSelected(item: PlanDecisionItem, event: unknown): void {
  item.selected = (event as { detail?: { value?: unknown } }).detail?.value === true;
}
function setPriority(item: PlanDecisionItem, event: unknown): void {
  const value = Number((event as { detail?: { value?: unknown } }).detail?.value);
  item.priority = (['low', 'medium', 'high'] as const)[value] ?? 'medium';
}

let timer: ReturnType<typeof setInterval> | undefined;
onMounted(() => { void refresh(); timer = setInterval(() => { if (!busy.value) void refresh(); }, 30_000); });
onUnmounted(() => { if (timer) clearInterval(timer); });
watch(() => props.sessionId, () => { void refresh(); });
defineExpose({ start, refresh });
</script>

<template>
  <view class="goal-plans">
    <view class="goal-date">
      <text>目标截止日期（可选）</text>
      <picker mode="date" :start="todayStr()" :value="targetDate || undefined" @change="targetDate = eventValue($event)">
        <text>{{ targetDate || '未设置' }}</text>
      </picker>
      <text v-if="targetDate" @tap="targetDate = ''">清除</text>
    </view>
    <text v-if="busy">目标规划处理中…</text>
    <view v-for="plan in visible" :key="plan.runId" class="goal-card">
      <text class="goal-title">{{ plan.kind === 'weekly_legacy' ? '旧一周计划' : '目标计划' }} · {{ plan.status }} · AI 生成</text>
      <text>{{ plan.goal }}</text>
      <text v-if="plan.targetDate">目标截止：{{ plan.targetDate }}</text>
      <view v-if="plan.status === 'awaiting_approval' && edits[plan.runId]">
        <view v-for="(item, index) in edits[plan.runId]" :key="item.id" class="goal-item">
          <text v-if="index === 0 || plan.draft?.[index - 1]?.phaseId !== plan.draft?.[index]?.phaseId" class="goal-phase">{{ plan.draft?.[index]?.phaseTitle ?? '任务' }}</text>
          <switch :checked="item.selected" @change="setSelected(item, $event)" />
          <input v-model="item.title" maxlength="200" placeholder="任务标题" />
          <input v-model="item.description" maxlength="2000" placeholder="任务说明（可选）" />
          <picker :range="['low','medium','high']" :value="['low','medium','high'].indexOf(item.priority)" @change="setPriority(item, $event)">
            <text>优先级：{{ item.priority }}</text>
          </picker>
          <picker mode="date" :start="plan.kind === 'goal' ? todayStr() : undefined" :end="plan.targetDate ?? undefined" :value="item.dueDate || undefined" @change="updateDate(plan.runId, index, eventValue($event))">
            <text>日期：{{ item.dueDate || '不设置' }}</text>
          </picker>
          <text v-if="item.dueDate && plan.kind === 'goal'" @tap="updateDate(plan.runId, index, '')">清除日期</text>
        </view>
        <view class="goal-actions"><button size="mini" :disabled="!!busyRuns[plan.runId]" @tap="decide(plan,'approve')">确认创建</button><button size="mini" :disabled="!!busyRuns[plan.runId]" @tap="decide(plan,'reject')">取消</button></view>
      </view>
      <view v-if="plan.approved?.length">
        <text v-for="phase in phaseProgress(plan)" :key="phase.title" class="goal-phase">{{ phase.title }}：{{ phase.done }} / {{ phase.total }} 完成{{ phase.missing ? `，${phase.missing} 项已删除` : '' }}</text>
      </view>
      <text v-if="diagnoses[plan.runId]">进度诊断：{{ Math.round(diagnoses[plan.runId].completionRate * 100) }}% · {{ diagnoses[plan.runId].riskLevel }}</text>
      <text v-if="plan.status === 'failed'">{{ plan.errorMessage || '执行失败' }}，已创建 {{ plan.createdTaskIds.length }} 项</text>
      <button v-if="plan.status === 'failed'" size="mini" :disabled="!!busyRuns[plan.runId]" @tap="resume(plan.runId)">重试剩余步骤</button>
      <view v-if="plan.status === 'completed'" class="goal-actions">
        <button size="mini" :disabled="!!busyRuns[plan.runId]" @tap="diagnose(plan.runId)">进度诊断</button>
        <button size="mini" :disabled="!!busyRuns[plan.runId]" @tap="replan(plan)">动态重排</button>
      </view>
    </view>
  </view>
</template>

<style scoped>
.goal-plans { padding: 12rpx 20rpx; display: flex; flex-direction: column; gap: 12rpx; }
.goal-date,.goal-actions { display: flex; align-items: center; gap: 14rpx; }
.goal-card { border: 3rpx solid #222; border-radius: 12rpx; padding: 14rpx; background: #fffdf5; display: flex; flex-direction: column; gap: 8rpx; }
.goal-title,.goal-phase { font-weight: 700; display: block; }
.goal-item { border-top: 1rpx solid #bbb; display: flex; flex-direction: column; gap: 6rpx; padding-top: 8rpx; }
.goal-item input { border: 1rpx solid #bbb; padding: 5rpx; }
</style>
