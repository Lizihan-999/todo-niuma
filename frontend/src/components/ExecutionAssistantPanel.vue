<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import type { Task } from '@todo/shared';
import {
	aiApi,
	isUnauthorizedError,
	taskApi,
	type AgentSkillSummary,
	type BlockerReasonCode,
	type TaskExecutionLog,
	type TodayFocusResult,
	type WeeklyReviewResult,
} from '@/api/client';

const props = defineProps<{
	tasks: Task[];
}>();

const emit = defineEmits<{
	close: [];
	error: [message: string];
	saved: [message: string];
	unauthorized: [];
}>();

function fail(err: unknown): void {
	if (isUnauthorizedError(err)) {
		emit('unauthorized');
		return;
	}
	emit('error', err instanceof Error && err.message ? err.message : '执行助手开小差了 🫠');
}

const openTasks = computed(() => props.tasks.filter((t) => !t.completed));

/* ---------------- 1. 今日最重要的三件事 ---------------- */
const focusLoading = ref(false);
const focusResult = ref<TodayFocusResult | null>(null);

async function loadTodayFocus(): Promise<void> {
	focusLoading.value = true;
	try {
		focusResult.value = await aiApi.todayFocus();
	} catch (err) {
		fail(err);
	} finally {
		focusLoading.value = false;
	}
}

/* ---------------- 2. 未完成任务原因记录 ---------------- */
const selectedTaskId = ref('');
const reasonCode = ref<BlockerReasonCode>('too_big');
const blockerNote = ref('');
const blockerBusy = ref(false);
const blockers = ref<TaskExecutionLog[]>([]);

const reasonOptions: Array<{ value: BlockerReasonCode; label: string }> = [
	{ value: 'too_big', label: '任务太大，不好下手' },
	{ value: 'blocked', label: '被外部条件阻塞' },
	{ value: 'time_conflict', label: '时间冲突，排不过来' },
	{ value: 'low_energy', label: '精力不足' },
	{ value: 'unclear', label: '目标不够清晰' },
	{ value: 'other', label: '其他原因' },
];

async function refreshBlockers(): Promise<void> {
	try {
		blockers.value = await taskApi.listBlockers();
	} catch {
		// 非阻塞
	}
}

async function handleRecordBlocker(): Promise<void> {
	const tid = selectedTaskId.value || openTasks.value[0]?.id || '';
	if (!tid) {
		emit('error', '当前没有未完成任务可记录卡点 👍');
		return;
	}
	blockerBusy.value = true;
	try {
		await taskApi.recordBlocker(tid, {
			reasonCode: reasonCode.value,
			note: blockerNote.value.trim() || undefined,
			saveMemory: true,
		});
		blockerNote.value = '';
		await refreshBlockers();
		emit('saved', '阻塞原因已记录，后续动态重排与复盘会自动参考 📝');
	} catch (err) {
		fail(err);
	} finally {
		blockerBusy.value = false;
	}
}

/* ---------------- 3. 每周复盘 ---------------- */
const reviewLoading = ref(false);
const reviewResult = ref<WeeklyReviewResult | null>(null);
const saveReviewMemory = ref(true);

async function loadWeeklyReview(): Promise<void> {
	reviewLoading.value = true;
	try {
		reviewResult.value = await aiApi.weeklyReview({ saveMemory: saveReviewMemory.value });
	} catch (err) {
		fail(err);
	} finally {
		reviewLoading.value = false;
	}
}

/* ---------------- 4. Agent Skills 目录 ---------------- */
const skills = ref<AgentSkillSummary[]>([]);

onMounted(async () => {
	if (!selectedTaskId.value && openTasks.value.length > 0) {
		selectedTaskId.value = openTasks.value[0].id;
	}
	await Promise.all([
		refreshBlockers(),
		aiApi
			.skills()
			.then((s) => {
				skills.value = s;
			})
			.catch(() => undefined),
	]);
});
</script>

<template>
	<div class="settings-mask" aria-hidden="true" @click="emit('close')"></div>
	<aside class="settings-panel" aria-label="AI 目标执行助手">
		<header class="settings-panel-head">
			<h2 class="settings-title">目标执行助手 🎯</h2>
			<button class="icon-btn settings-close" type="button" aria-label="关闭执行助手" @click="emit('close')">
				✕
			</button>
		</header>

		<div class="settings-body">
			<!-- 今日最重要的三件事 -->
			<section class="settings-section">
				<h3 class="section-title">今日最重要的三件事 🔥</h3>
				<p class="settings-hint">综合逾期、截止日、目标关键路径和阻塞记录，帮你减负聚焦。</p>
				<button class="btn btn--yellow settings-full" type="button" :disabled="focusLoading" @click="loadTodayFocus()">
					{{ focusLoading ? '推算今日重点中…' : '生成今日 Top 3 🎯' }}
				</button>
				<div v-if="focusResult" class="exec-card">
					<p class="exec-meta">
						{{ focusResult.aiGenerated ? '🏷️ AI 生成内容 · 请核实后采纳' : '🧮 智能规则排班（未消耗 AI 额度）' }}
					</p>
					<p class="exec-summary">{{ focusResult.summary }}</p>
					<ol class="exec-list">
						<li v-for="(item, i) in focusResult.items" :key="item.taskId" class="exec-item">
							<strong>{{ i + 1 }}. {{ item.title }}</strong>
							<p class="exec-sub">{{ item.reason }} · 下一步：{{ item.nextStep }}</p>
						</li>
					</ol>
				</div>
			</section>

			<hr class="dashed-sep" />

			<!-- 记录未完成原因 -->
			<section class="settings-section">
				<h3 class="section-title">未完成原因 / 卡点打卡 🧩</h3>
				<label class="settings-field">
					<span class="settings-label">选择未完成任务</span>
					<select v-model="selectedTaskId" class="input">
						<option v-if="openTasks.length === 0" value="">暂无未完成任务</option>
						<option v-for="t in openTasks" :key="t.id" :value="t.id">{{ t.title }}</option>
					</select>
				</label>
				<label class="settings-field">
					<span class="settings-label">卡点原因</span>
					<select v-model="reasonCode" class="input">
						<option v-for="r in reasonOptions" :key="r.value" :value="r.value">{{ r.label }}</option>
					</select>
				</label>
				<label class="settings-field">
					<span class="settings-label">补充说明（可选，≤300 字）</span>
					<input v-model="blockerNote" class="input" maxlength="300" placeholder="例如：接口文档还没齐 / 晚上太累" />
				</label>
				<button class="btn btn--blue settings-full" type="button" :disabled="blockerBusy || openTasks.length === 0" @click="handleRecordBlocker()">
					{{ blockerBusy ? '记录中…' : '记一笔卡点原因 📝' }}
				</button>
				<p v-if="blockers.length" class="settings-hint">已记录 {{ blockers.length }} 条近期执行日志。</p>
			</section>

			<hr class="dashed-sep" />

			<!-- 每周复盘 -->
			<section class="settings-section">
				<h3 class="section-title">每周执行复盘 📅</h3>
				<label class="settings-hint">
					<input v-model="saveReviewMemory" type="checkbox" /> 复盘摘要同步沉淀为长期记忆（recap）
				</label>
				<button class="btn btn--green settings-full" type="button" :disabled="reviewLoading" @click="loadWeeklyReview()">
					{{ reviewLoading ? '生成复盘中…' : '生成近 7 日复盘 📊' }}
				</button>
				<div v-if="reviewResult" class="exec-card">
					<p class="exec-meta">
						{{ reviewResult.periodStart }} ~ {{ reviewResult.periodEnd }} ·
						{{ reviewResult.aiGenerated ? '🏷️ AI 生成内容 · 请核实' : '🧮 确定性数据复盘' }}
					</p>
					<p class="exec-summary">{{ reviewResult.summary }}</p>
					<p class="exec-sub">
						完成 {{ reviewResult.stats.completedOnce }} 项 · 打卡 {{ reviewResult.stats.dailyCheckins }} 项 · 阻塞 {{ reviewResult.stats.blockersLogged }} 次
					</p>
					<ul class="exec-list">
						<li v-for="h in reviewResult.highlights" :key="h">✨ {{ h }}</li>
						<li v-for="b in reviewResult.blockerInsights" :key="b">🔍 {{ b }}</li>
						<li v-for="n in reviewResult.nextWeekFocus" :key="n">➡️ {{ n }}</li>
					</ul>
				</div>
			</section>

			<hr class="dashed-sep" />

			<!-- 已装载技能目录 -->
			<section v-if="skills.length" class="settings-section">
				<h3 class="section-title">内置执行教练 Skills 🧰</h3>
				<ul class="exec-list">
					<li v-for="sk in skills" :key="sk.id" class="exec-sub">
						<strong>{{ sk.name }}</strong>（<code>{{ sk.id }}</code>）：{{ sk.description }}
					</li>
				</ul>
			</section>
		</div>
	</aside>
</template>

<style scoped>
.exec-card { margin-top: 10px; padding: 10px; border: 2px solid #222; border-radius: 8px; background: #fffdf5; }
.exec-meta { font-size: 12px; color: #7a5f18; margin: 0 0 6px; }
.exec-summary { font-size: 13px; font-weight: 700; margin: 0 0 6px; }
.exec-list { margin: 6px 0 0; padding-left: 18px; display: grid; gap: 6px; font-size: 13px; }
.exec-item { line-height: 1.4; }
.exec-sub { font-size: 12px; color: #555; margin: 2px 0 0; }
</style>
