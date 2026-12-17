<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, ref, watch } from 'vue';

import type { CompletedFilter, Task, TaskCreateInput, TaskSortKey } from '@todo/shared';

import { ApiError, isUnauthorizedError, kbApi } from '@/api/client';
import FilterBar from '@/components/FilterBar.vue';
import LoginView from '@/components/LoginView.vue';
import MemeToast from '@/components/MemeToast.vue';
import OverdueBanner from '@/components/OverdueBanner.vue';
import TagManager from '@/components/TagManager.vue';
import TaskForm from '@/components/TaskForm.vue';
import TaskList from '@/components/TaskList.vue';
import { useAiDrafts } from '@/composables/useAiDrafts';
import { useChat } from '@/composables/useChat';
import { useAuth } from '@/composables/useAuth';
import { useProfile } from '@/composables/useProfile';
import { useTags } from '@/composables/useTags';
import { useTasks } from '@/composables/useTasks';
import { useVoiceInput } from '@/composables/useVoiceInput';
import { completionQuotes, pickRandom, welcomeQuotes } from '@/data/quotes';
import { fireConfetti } from '@/utils/confetti';

// 牛马军师面板：登录后才可能打开，懒加载拆出独立 chunk，不拖累首屏
const AiPanel = defineAsyncComponent(() => import('@/components/AiPanel.vue'));
// 设置中心同款懒加载：点徽章/引导跳转时才加载独立 chunk
const SettingsPanel = defineAsyncComponent(() => import('@/components/SettingsPanel.vue'));
// 知识库：与军师/设置同款懒加载，独立 chunk，不拖首屏
const KbPanel = defineAsyncComponent(() => import('@/components/KbPanel.vue'));
// 军师陪聊：同款懒加载独立 chunk
const ChatPanel = defineAsyncComponent(() => import('@/components/ChatPanel.vue'));
// 目标执行助手：今日聚焦三件事 / 阻塞记录 / 每周复盘
const ExecutionAssistantPanel = defineAsyncComponent(() => import('@/components/ExecutionAssistantPanel.vue'));


const {
	tasks,
	displayTasks,
	loading,
	error,
	sortBy,
	order,
	overdueCount,
	aiRankingActive,
	fetchTasks,
	setSort,
	toggleOrder,
	createTask,
	updateTask,
	toggleComplete,
	removeTask,
	reset: resetTasks,
	applyAiRanking,
} = useTasks();

const {
	tags,
	activeTagId,
	fetchTags,
	createTag,
	updateTag,
	removeTag,
	setActiveTag,
	reset: resetTags,
} = useTags();

const { user, checking, checkSession, logout, markLoggedOut } = useAuth();

// 个人信息单例：顶栏徽章/设置中心/军师引导共享同一份档案与钥匙状态

const { profile, avatarUrl, fetchProfile, markAiKeyMissing, reset: resetProfile } = useProfile();

// 修复(p3)：军师草稿是模块级单例，账号切换/登出时统一清零，杜绝跨账号草稿泄漏
const { clear: clearAiDrafts } = useAiDrafts();
// 四期：陪聊单例清零，杜绝跨账号会话残留
const { clear: clearChat } = useChat();
// 修复轮 C8（M6）：语音输入同为模块级单例，登出/切号时复位，杜绝跨账号转写残留
const { resetVoice } = useVoiceInput();

const completedFilter = ref<CompletedFilter>('all');
const editing = ref<Task | null>(null);
const showAiPanel = ref(false);
const showSettings = ref(false);
const showKb = ref(false);
const showChat = ref(false);
const showExecAssistant = ref(false);

const toastMessage = ref('');
const toastKey = ref(0);
const bootError = ref('');
// 横幅显隐始终由响应式逾期计数派生，保证乐观增删改后实时更新（修复：会话内删除最后一个逾期任务后横幅不消失）
const showOverdueBanner = computed(() => overdueCount.value > 0);

const activeTag = computed(() => tags.value.find((t) => t.id === activeTagId.value));

/* 顶栏徽章：档案优先，回落工号；头像无则首字符占位 */
const headerName = computed(() => profile.value?.displayName?.trim() || user.value?.username || '');
const headerMotto = computed(() => profile.value?.motto ?? '');
const headerInitial = computed(() => user.value?.username?.[0] ?? '');

function showToast(message: string): void {
	toastMessage.value = message;
	toastKey.value += 1;
}

/**
 * 认证切换时把数据视图清回初始：
 * 修复上一账号任务/标签短暂残留的视觉泄漏。
 * reset 同时让在途请求作废，旧账号晚到的响应不会被写入。
 */
function resetAllViews(): void {
	resetTasks();
	resetTags();
	resetProfile();
	// 修复(p3)：军师草稿跨账号清零——上一账号的拆解草稿不得被下一账号上架
	clearAiDrafts();
	completedFilter.value = 'all';
	editing.value = null;
	bootError.value = '';
	// 账号切换/登出时同步关军师面板与设置中心，避免跨账号残留草稿交互/档案串号
	showAiPanel.value = false;
	showSettings.value = false;
	showKb.value = false;
	showChat.value = false;
	showExecAssistant.value = false;
	clearChat();
	// 修复轮 C8（M6）：语音单例复位——中止在途转写请求并作废其结果，上一账号的转写不得写给下一账号
	resetVoice();
}

function buildFilter(): { tagId?: string; completed?: boolean } {
	return {
		tagId: activeTagId.value,
		completed: completedFilter.value === 'all' ? undefined : completedFilter.value === 'done',
	};
}

async function refreshTasks(): Promise<void> {
	await fetchTasks(buildFilter());
}

/** 首屏数据：标签/任务/个人档案并行拉取；任一 401 → 回登录态 */
async function boot(): Promise<void> {
	bootError.value = '';
	const results = await Promise.allSettled([fetchTags(), refreshTasks(), fetchProfile()]);
	if (results.some((r) => r.status === 'rejected' && isUnauthorizedError(r.reason))) {
		sessionExpired();
		return;
	}
	if (results[0].status === 'rejected') {
		bootError.value = '标签间塌房了，稍后再试';
	}
}

/** 业务请求收到 401（登录失效）→ 重置为未登录态回到登录页 */
function sessionExpired(): void {
	// 已登出时（如登出后在途请求才带 401 回来）不重复处理、不弹无效提示；
	// 视图重置统一由下方 watch(user) 驱动，这里不重复调用
	if (!user.value) return;
	markLoggedOut();
	showToast('登录已失效，请重新打卡 🕐');
}

/*
 * 认证状态的唯一响应式驱动（不再依赖 LoginView emit 事件链）：
 * - null → 有效用户（登录/注册成功、刷新保持登录）：重置视图 + 欢迎梗语 + 拉当前账号数据
 * - 有效用户 → null（登出 / 401 失效）：重置视图（幂等，多处触发无副作用）
 * - 有效用户 → 另一用户：同上重新加载（守卫住理论路径）
 * watch 回调在 user 赋值后必然执行（Vue 响应式保证，不依赖组件挂载/渲染时序），
 * 状态存于模块级单例，主界面挂载时直接渲染已就绪数据。
 */
watch(user, (next, prev) => {
	if ((next?.id ?? null) === (prev?.id ?? null)) return;
	resetAllViews();
	if (next) {
		showToast(pickRandom(welcomeQuotes));
		void boot();
	}
});

onMounted(async () => {
	// 首屏只探测登录态：me 成功后 user 变化会触发上方 watch 统一加载数据
	await checkSession();
});

watch([activeTagId, completedFilter], () => {
	// 未登录（含登出重置瞬间）不发业务请求
	if (!user.value) return;
	void refreshTasks().catch((err: unknown) => {
		if (isUnauthorizedError(err)) sessionExpired();
	});
});

/* ---------------- 登录门控 ---------------- */

/** 登出：只清登录态，视图重置由 watch(user) 统一驱动（幂等） */
async function handleLogout(): Promise<void> {
	await logout();
	showToast('已打卡下班，牛马保重 🌙');
}

/* ---------------- 牛马军师 ---------------- */

/** 批量入库成功：刷列表 + 梗语（面板内部已清空草稿） */
async function handleAiImported(count: number): Promise<void> {
	try {
		await refreshTasks();
		showToast(`军师拆的 ${count} 条活已上架，开干！📦`);
	} catch (err) {
		if (isUnauthorizedError(err)) {
			sessionExpired();
			return;
		}
		showToast(`刷新翻车了：${error.value}`);
	}
}

/** 照此执行：套用军师排名（不重拉，纯前端重排；切排序/新拉取即还原） */
function handleApplyRanking(ids: string[]): void {
	applyAiRanking(ids);
	showToast('军师排班已生效，切排序即还原 🪄');
}

/* ---------------- 任务交互 ---------------- */

async function handleToggle(task: Task): Promise<void> {
	const wasCompleted = task.completed;
	try {
		await toggleComplete(task);
		// 有筛选条件时，完成状态变更会让该项与筛选语义不一致，重拉一次保持一致
		if (completedFilter.value !== 'all' || activeTagId.value) {
			await refreshTasks();
		}
		if (!wasCompleted) {
			fireConfetti();
			showToast(pickRandom(completionQuotes));
		}
	} catch (err) {
		if (isUnauthorizedError(err)) {
			sessionExpired();
			return;
		}
		showToast(`翻车了：${error.value}`);
	}
}

function startEdit(task: Task): void {
	editing.value = task;
	window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function handleSubmit(payload: TaskCreateInput): Promise<void> {
	try {
		if (editing.value) {
			await updateTask(editing.value.id, {
				...payload,
				// 编辑时清空描述/截止日期 → 传 null 让后端清除
				description: payload.description ?? null,
				dueDate: payload.dueDate ?? null,
			});
			editing.value = null;
			showToast('改好了，这活焕然一新 ✨');
		} else {
			await createTask(payload);
			showToast('新活已上架，开干！💪');
		}
	} catch (err) {
		if (isUnauthorizedError(err)) {
			sessionExpired();
			return;
		}
		showToast(`翻车了：${error.value}`);
	}
}

async function handleRemove(task: Task): Promise<void> {
	if (!window.confirm('确定把这个活送走？')) return;
	try {
		await removeTask(task.id);
		if (editing.value?.id === task.id) editing.value = null;
		showToast('这个活已被体面地送走 🕊️');
	} catch (err) {
		if (isUnauthorizedError(err)) {
			sessionExpired();
			return;
		}
		showToast(`送不走：${error.value}`);
	}
}

/** 三期·任务沉淀：完成态火种按钮把这条活送进知识库（fire-and-toast，不阻塞主流程） */
async function handleSinkTask(task: Task): Promise<void> {
	try {
		// 修复(p3)：任务标题上限 200/描述上限 2000，与知识库上限（title ≤80、content ≤2000）不匹配，
		// 长任务沉淀会注定 400——发送前裁剪；内容用原始完整标题拼接后再截，保证长标题不丢前文
		const title = task.title.slice(0, 80);
		const content = (task.description ? `${task.title}\n${task.description}` : task.title).slice(0, 2000);
		await kbApi.create({
			source: 'task',
			title,
			content,
			sourceRef: task.id,
		});
		showToast('这活已沉淀进知识库，军师记小本本了 📚');
	} catch (err) {
		if (isUnauthorizedError(err)) {
			sessionExpired();
			return;
		}
		// 402 = 没钥匙：标记缺钥匙并引导去设置中心配
		if (err instanceof ApiError && err.status === 402) {
			markAiKeyMissing();
			showToast('入库要先给军师一把钥匙 🔑 去设置中心配一下');
			showSettings.value = true;
			return;
		}
		showToast(err instanceof ApiError ? `沉淀失败：${err.message}` : '沉淀翻车了，稍后再试 🥲');
	}
}

function handleSort(key: TaskSortKey): void {
	void setSort(key).catch((err: unknown) => {
		if (isUnauthorizedError(err)) sessionExpired();
	});
}

function handleToggleOrder(): void {
	void toggleOrder().catch((err: unknown) => {
		if (isUnauthorizedError(err)) sessionExpired();
	});
}

/** 错误卡上的“再冲一次” */
function handleRetry(): void {
	void refreshTasks().catch((err: unknown) => {
		if (isUnauthorizedError(err)) sessionExpired();
	});
}

/* ---------------- 标签交互 ---------------- */

async function handleCreateTag(name: string): Promise<void> {
	try {
		await createTag({ name });
		showToast('新标签到货 🏷️');
	} catch (err) {
		if (isUnauthorizedError(err)) {
			sessionExpired();
			return;
		}
		showToast(err instanceof Error ? err.message : '标签创建失败');
	}
}

async function handleRenameTag(id: string, name: string): Promise<void> {
	try {
		await updateTag(id, { name });
	} catch (err) {
		if (isUnauthorizedError(err)) {
			sessionExpired();
			return;
		}
		showToast(err instanceof Error ? err.message : '标签改名失败');
	}
}

async function handleRemoveTag(id: string): Promise<void> {
	try {
		await removeTag(id);
		// 标签删除后任务上的标签可能已被后端清理，刷新一次
		await refreshTasks();
	} catch (err) {
		if (isUnauthorizedError(err)) {
			sessionExpired();
			return;
		}
		showToast(err instanceof Error ? err.message : '标签撕不掉');
	}
}
</script>

<template>
	<div class="page">
		<!-- 梗语录 Toast 在登录/未登录两态都可弹（登录成功/登出也要整活） -->
		<MemeToast
			v-if="toastMessage"
			:key="toastKey"
			:message="toastMessage"
			@close="toastMessage = ''"
		/>

		<!-- 启动探测登录态：梗式加载屏 -->
		<div v-if="checking" class="boot-screen">
			<p class="boot-text">正在打卡…</p>
			<p class="boot-sub">牛马身份核验中 🪪</p>
		</div>

		<!-- 未登录：牛马打卡处（登录/注册成功后 user 变化由 App 层 watch 统一驱动） -->
		<LoginView v-else-if="!user" />

		<!-- 已登录：全部原有界面（任务列表/娱乐机制零改动） -->
		<template v-else>
			<header class="hero">
				<span class="deco deco--circle" aria-hidden="true"></span>
				<span class="deco deco--triangle" aria-hidden="true"></span>
				<span class="deco deco--square" aria-hidden="true"></span>
				<div class="hero-top">
					<h1 class="hero-title">牛马待办</h1>
					<div class="user-box">
						<button
							class="user-chip"
							type="button"
							:aria-expanded="showSettings"
							aria-label="打开设置中心"
							@click="showSettings = true"
						>
							<img v-if="avatarUrl" class="user-avatar" :src="avatarUrl" alt="头像" />
							<span v-else class="user-avatar user-avatar--ph" aria-hidden="true">{{ headerInitial }}</span>
							<span class="user-chip-text">
								<span class="user-name">{{ headerName }}</span>
								<span v-if="headerMotto" class="user-motto">{{ headerMotto }}</span>
							</span>
						</button>
						<button
							class="btn btn--mini btn--blue"
							type="button"
							:aria-expanded="showAiPanel"
							@click="showAiPanel = !showAiPanel"
						>
							牛马军师 🧠
						</button>
						<button
							class="btn btn--mini btn--green"
							type="button"
							:aria-expanded="showKb"
							@click="showKb = !showKb"
						>
							知识库 📚
						</button>
						<button
							class="btn btn--mini btn--blue"
							type="button"
							:aria-expanded="showChat"
							@click="showChat = !showChat"
						>
							军师陪聊 💬
						</button>
						<button
							class="btn btn--mini btn--yellow"
							type="button"
							:aria-expanded="showExecAssistant"
							@click="showExecAssistant = !showExecAssistant"
						>
							今日聚焦 🎯
						</button>
						<button class="btn btn--mini btn--pink" type="button" @click="handleLogout()">
							下班打卡 🏃
						</button>
					</div>
				</div>
				<p class="hero-subtitle">
					<span class="marker">干完这单就下班</span> · 每一块砖都算数 🧱
				</p>
			</header>

			<OverdueBanner v-if="showOverdueBanner" :count="overdueCount" />

			<div v-if="bootError" class="error-card">💥 {{ bootError }}</div>

			<main class="layout">
				<aside class="side">
					<TagManager
						class="card"
						:tags="tags"
						:active-tag-id="activeTagId"
						@select="setActiveTag"
						@create="handleCreateTag"
						@rename="handleRenameTag"
						@remove="handleRemoveTag"
					/>
					<FilterBar
						class="card"
						:value="completedFilter"
						:active-tag="activeTag"
						@change="completedFilter = $event"
						@clear-tag="setActiveTag(undefined)"
					/>
				</aside>

				<section class="main-col">
					<TaskForm
						:key="editing ? editing.id : 'new'"
						class="card"
						:initial="editing ?? undefined"
						:tags="tags"
						:submit-text="editing ? '改好了 ✔' : '上架新活 📦'"
						@submit="handleSubmit"
						@cancel="editing = null"
					/>

					<div v-if="error" class="error-card">
						💥 拉取翻车：{{ error }}
						<button class="btn btn--mini" type="button" @click="handleRetry()">
							再冲一次
						</button>
					</div>

					<TaskList
						:tasks="displayTasks"
						:tags="tags"
						:loading="loading"
						:sort-by="sortBy"
						:order="order"
						@sort="handleSort"
						@toggle-order="handleToggleOrder"
						@toggle="handleToggle"
						@edit="startEdit"
						@remove="handleRemove"
						@sink="handleSinkTask"
					/>
				</section>
			</main>

			<footer class="footer">
				牛马待办 · 搬砖有排面，摸鱼有底线 🐟
				<p class="footer-note">☁️ 数据已上云，换设备同账号同步</p>
			</footer>

			<!-- 牛马军师抽屉：覆盖层，不动 .layout 网格 -->
			<AiPanel
				v-if="showAiPanel"
				:tasks="tasks"
				:ai-ranking-active="aiRankingActive"
				@close="showAiPanel = false"
				@imported="handleAiImported"
				@apply-ranking="handleApplyRanking"
				@error="showToast($event)"
				@unauthorized="sessionExpired()"
				@open-settings="showSettings = true"
			/>

			<!-- 设置中心：工牌信息 + 军师密钥，懒加载独立 chunk -->
			<SettingsPanel
				v-if="showSettings"
				@close="showSettings = false"
				@saved="showToast($event)"
				@error="showToast($event)"
				@unauthorized="sessionExpired()"
			/>
			<!-- 知识库抽屉：与军师/设置同款懒加载独立 chunk -->
			<KbPanel
				v-if="showKb"
				@close="showKb = false"
				@error="showToast($event)"
				@unauthorized="sessionExpired()"
				@open-settings="showSettings = true"
			/>
			<!-- 四期：军师陪聊抽屉 -->
			<ChatPanel
				v-if="showChat"
				@close="showChat = false"
				@error="showToast($event)"
				@unauthorized="sessionExpired()"
				@open-settings="showSettings = true"
				@tasks-changed="void refreshTasks().catch(() => {})"
			/>
			<!-- P1：AI 目标执行助手（今日三件事 / 阻塞原因 / 每周复盘） -->
			<ExecutionAssistantPanel
				v-if="showExecAssistant"
				:tasks="tasks"
				@close="showExecAssistant = false"
				@saved="showToast($event)"
				@error="showToast($event)"
				@unauthorized="sessionExpired()"
			/>
		</template>
	</div>
</template>
