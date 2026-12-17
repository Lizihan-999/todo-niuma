<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';

import type { ProfilePatch } from '@todo/shared';

import { ApiError, authApi, isUnauthorizedError, profileApi, type AiUsageSummary, type FeedbackCategory } from '@/api/client';
import { useAuth } from '@/composables/useAuth';
import { useProfile } from '@/composables/useProfile';
import { compressAvatar } from '@/utils/avatarCompress';

const emit = defineEmits<{
	close: [];
	/** 保存/钥匙操作成功：外层弹梗语 toast */
	saved: [message: string];
	/** 普通失败：外层走 MemeToast */
	error: [message: string];
	/** 401 登录失效：外层回登录态 */
	unauthorized: [];
}>();

const { user, markLoggedOut } = useAuth();
const { profile, avatarUrl, fetchProfile, updateProfile, setApiKey, removeApiKey } = useProfile();

/** 统一错误出口：401 透传给外层回登录态，其余走梗语 toast */
function fail(err: unknown): void {
	if (isUnauthorizedError(err)) {
		emit('unauthorized');
		return;
	}
	emit('error', err instanceof Error && err.message ? err.message : '操作翻车了，稍后再试 🫠');
}

/* ---------------- 初始化：拉最新档案（徽章缓存可能与后端不一致） ---------------- */

const loadingProfile = ref(false);

onMounted(async () => {
	loadingProfile.value = true;
	try {
		await fetchProfile();
		void loadAiUsage();
	} catch (err) {
		fail(err);
	} finally {
		loadingProfile.value = false;
	}
});

/* ---------------- 区块① 个人信息 ---------------- */

const NAME_MAX = 30;
const MOTTO_MAX = 100;

/** 档案就绪后回填表单；档案变化（如保存成功回写）不覆盖用户正在编辑的内容 */
const nameInput = ref('');
const mottoInput = ref('');
const formReady = ref(false);

watch(profile, (p) => {
	if (formReady.value || !p) return;
	nameInput.value = p.displayName ?? '';
	mottoInput.value = p.motto ?? '';
	formReady.value = true;
}, { immediate: true });

/* 头像：点选 → 压缩 → 预览；未保存前是待传状态 */
const pendingAvatar = ref('');
const avatarBusy = ref(false);
const avatarFileInput = ref<HTMLInputElement | null>(null);

function openAvatarPicker(): void {
	avatarFileInput.value?.click();
}

const previewUrl = computed(() => {
	if (pendingAvatar.value) return pendingAvatar.value;
	if (profile.value?.hasAvatar) return avatarUrl.value;
	return '';
});

async function handlePickAvatar(event: Event): Promise<void> {
	const input = event.target as HTMLInputElement;
	const file = input.files?.[0];
	input.value = ''; // 允许重复选同一张图
	if (!file) return;
	avatarBusy.value = true;
	try {
		pendingAvatar.value = await compressAvatar(file);
	} catch (err) {
		fail(err);
	} finally {
		avatarBusy.value = false;
	}
}

const savingProfile = ref(false);

/** 保存：昵称/签名空串视为清除（显式 null）；头像仅在有改动时进 PATCH */
async function handleSaveProfile(): Promise<void> {
	if (!profile.value) return;
	savingProfile.value = true;
	const patch: ProfilePatch = {
		displayName: nameInput.value.trim() === '' ? null : nameInput.value.trim(),
		motto: mottoInput.value,
	};
	if (pendingAvatar.value) patch.avatar = pendingAvatar.value;
	try {
		await updateProfile(patch);
		pendingAvatar.value = '';
		emit('saved', '档案已更新，牛马门面焕然一新 ✨');
	} catch (err) {
		fail(err);
	} finally {
		savingProfile.value = false;
	}
}

const removingAvatar = ref(false);

/** 移除头像：显式 null 让后端清除，徽章回落首字符占位 */
async function handleRemoveAvatar(): Promise<void> {
	if (!profile.value?.hasAvatar && !pendingAvatar.value) return;
	removingAvatar.value = true;
	try {
		if (pendingAvatar.value) {
			// 还没保存的待传头像：本地撤销即可，不打扰后端
			pendingAvatar.value = '';
		} else {
			await updateProfile({ avatar: null });
			emit('saved', '头像已卸任，工牌字顶上 🪪');
		}
	} catch (err) {
		fail(err);
	} finally {
		removingAvatar.value = false;
	}
}

/* ---------------- 区块② 军师密钥（自带百炼 Key） ---------------- */

const keyConfigured = computed(() => profile.value?.aiKey.configured === true);
const keyMasked = computed(() => profile.value?.aiKey.masked ?? null);

/** 未配置或点「更换」时进入输入态 */
const keyEditing = ref(false);
const keyInput = ref('');
const keyVisible = ref(false);
const keySaving = ref(false);
/** 后端实测结果：成功掩码 / 密钥无效 / 连不上，即时展示 */
const keyResult = ref('');

function startEditKey(): void {
	keyEditing.value = true;
	keyInput.value = '';
	keyVisible.value = false;
	keyResult.value = '';
}

async function handleSaveKey(): Promise<void> {
	// 按钮不设空禁用：空输入也要即时回显提示，杜绝“首次点击无反应”
	const key = keyInput.value.trim();
	if (!key) {
		keyResult.value = '先贴上密钥，军师才能认门 🔑';
		return;
	}
	keySaving.value = true;
	keyResult.value = '';
	try {
		const info = await setApiKey(key);
		keyEditing.value = false;
		keyInput.value = '';
		keyResult.value = '';
		emit('saved', `军师钥匙已上岗（${info.masked ?? '已配置'}），放心使唤 🔑`);
	} catch (err) {
		if (isUnauthorizedError(err)) {
			emit('unauthorized');
			return;
		}
		if (err instanceof ApiError) {
			if (err.status === 400) keyResult.value = '密钥无效：去百炼控制台核对一下 🔍';
			else if (err.status === 502) keyResult.value = '连不上百炼，稍后再试 🌪️';
			else if (err.status === 503) keyResult.value = '服务端没配加密密钥，钥匙没处放，联系管理员 🔧';
			else keyResult.value = err.message || '钥匙交接翻车了 🫠';
		} else {
			keyResult.value = '钥匙交接翻车了 🫠';
		}
	} finally {
		keySaving.value = false;
	}
}

const keyRemoving = ref(false);

async function handleRemoveKey(): Promise<void> {
	if (!window.confirm('确定把军师钥匙销毁？之后军师功能要重新配钥匙。')) return;
	keyRemoving.value = true;
	try {
		await removeApiKey();
		keyEditing.value = false;
		keyInput.value = '';
		emit('saved', '钥匙已销毁，军师原地待命 🧎');
	} catch (err) {
		fail(err);
	} finally {
		keyRemoving.value = false;
	}
}

/* ---------------- 区块③ AI 用量与配额 ---------------- */

const aiUsage = ref<AiUsageSummary | null>(null);
async function loadAiUsage(): Promise<void> {
	try {
		aiUsage.value = await profileApi.aiUsage();
	} catch {
		// 统计拉取失败不阻断设置面板
	}
}

/* ---------------- 区块④ 意见反馈 ---------------- */

const feedbackCategory = ref<FeedbackCategory>('bug');
const feedbackContent = ref('');
const feedbackBusy = ref(false);

async function handleSubmitFeedback(): Promise<void> {
	const content = feedbackContent.value.trim();
	if (!content) {
		emit('error', '先写点反馈内容再提交 📝');
		return;
	}
	feedbackBusy.value = true;
	try {
		await profileApi.submitFeedback({ category: feedbackCategory.value, content });
		feedbackContent.value = '';
		emit('saved', '反馈已收到，感谢帮牛马待办变得更好 🙏');
	} catch (err) {
		fail(err);
	} finally {
		feedbackBusy.value = false;
	}
}

/* ---------------- 区块⑤ 隐私与账号管理 ---------------- */

const exportingData = ref(false);
const unbindingWx = ref(false);
const deletingAccount = ref(false);

async function handleExportData(): Promise<void> {
	exportingData.value = true;
	try {
		const data = await profileApi.exportData();
		const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = `todo-data-${new Date().toISOString().slice(0, 10)}.json`;
		a.click();
		URL.revokeObjectURL(url);
		emit('saved', '个人数据 JSON 已导出 📦');
	} catch (err) {
		fail(err);
	} finally {
		exportingData.value = false;
	}
}

async function handleUnbindWechat(): Promise<void> {
	if (!window.confirm('确定解除当前账号的微信绑定？后续仍可使用用户名和密码登录。')) return;
	unbindingWx.value = true;
	try {
		await authApi.unbindWechat();
		emit('saved', '已解除微信绑定 🔓');
	} catch (err) {
		fail(err);
	} finally {
		unbindingWx.value = false;
	}
}

async function handleDeleteAccount(): Promise<void> {
	if (
		!window.confirm(
			'警告：注销账号将永久删除所有任务、标签、知识库、长期记忆和聊天记录，不可恢复！确定继续？',
		)
	) {
		return;
	}
	deletingAccount.value = true;
	try {
		await profileApi.deleteAccount();
		markLoggedOut();
		emit('close');
		emit('saved', '账号已永久注销，后会有期 👋');
	} catch (err) {
		fail(err);
	} finally {
		deletingAccount.value = false;
	}
}
</script>

<template>
	<div class="settings-mask" aria-hidden="true" @click="emit('close')"></div>

	<aside class="settings-panel" aria-label="设置中心">
		<header class="settings-panel-head">
			<h2 class="settings-title">设置中心 🛠️</h2>
			<button class="icon-btn settings-close" type="button" aria-label="关闭设置中心" @click="emit('close')">
				✕
			</button>
		</header>

		<div class="settings-body">
			<p v-if="loadingProfile && !profile" class="settings-loading">正在翻档案柜… 🗄️</p>

			<!-- 区块① 个人信息 -->
			<section v-if="profile" class="settings-section">
				<h3 class="section-title">牛马工牌 🪪</h3>

				<div class="settings-avatar-row">
					<button
						class="settings-avatar-pick"
						type="button"
						:disabled="avatarBusy"
						aria-label="上传新头像"
						:style="previewUrl ? { backgroundImage: `url(${previewUrl})` } : undefined"
						@click="openAvatarPicker()"
					>
						<span v-if="!previewUrl" class="settings-avatar-placeholder">
							{{ user?.username?.[0] ?? '牛' }}
						</span>
					</button>
					<input
						ref="avatarFileInput"
						type="file"
						accept="image/jpeg,image/png"
						hidden
						:disabled="avatarBusy"
						@change="handlePickAvatar($event)"
					/>
					<div class="settings-avatar-actions">
						<p class="settings-hint">
							{{ avatarBusy ? '头像压缩中…' : pendingAvatar ? '新头像待保存 💾' : '点大图换头像（JPEG/PNG）' }}
						</p>
						<button
							class="btn btn--mini btn--pink"
							type="button"
							:disabled="removingAvatar || (!profile.hasAvatar && !pendingAvatar)"
							@click="handleRemoveAvatar()"
						>
							移除头像 🧹
						</button>
					</div>
				</div>

				<label class="settings-field">
					<span class="settings-label">显示名（不填用工号 {{ user?.username }}）</span>
					<input
						v-model="nameInput"
						class="input"
						type="text"
						maxlength="30"
						placeholder="比如：搬砖小王子"
					/>
					<span class="settings-count" :class="{ over: nameInput.length >= NAME_MAX }">
						{{ nameInput.length }}/{{ NAME_MAX }}
					</span>
				</label>

				<label class="settings-field">
					<span class="settings-label">个性签名</span>
					<input
						v-model="mottoInput"
						class="input"
						type="text"
						maxlength="100"
						placeholder="比如：干完这单就下班"
					/>
					<span class="settings-count" :class="{ over: mottoInput.length >= MOTTO_MAX }">
						{{ mottoInput.length }}/{{ MOTTO_MAX }}
					</span>
				</label>

				<button
					class="btn btn--yellow settings-full"
					type="button"
					:disabled="savingProfile || loadingProfile"
					@click="handleSaveProfile()"
				>
					{{ savingProfile ? '档案更新中…' : '保存档案 💾' }}
				</button>
			</section>

			<hr class="dashed-sep" />

			<!-- 区块② 军师密钥 -->
			<section v-if="profile" class="settings-section">
				<h3 class="section-title">军师密钥 🔑</h3>
				<p class="settings-hint">自带百炼 API Key，军师拆解/识图/排班用你自己的额度，密钥加密存放、永不回显。</p>

				<!-- 已配置：掩码 + 更换/删除 -->
				<template v-if="keyConfigured && !keyEditing">
					<div class="settings-key-row">
						<span class="badge settings-key-badge">🔐 {{ keyMasked ?? '已配置' }}</span>
					</div>
					<div class="settings-key-actions">
						<button class="btn btn--mini btn--blue" type="button" @click="startEditKey()">
							更换钥匙 🔁
						</button>
						<button
							class="btn btn--mini btn--pink"
							type="button"
							:disabled="keyRemoving"
							@click="handleRemoveKey()"
						>
							{{ keyRemoving ? '销毁中…' : '删除钥匙 🗑️' }}
						</button>
					</div>
				</template>

				<!-- 未配置或更换：输入 + 可见切换 + 实测保存 -->
				<template v-else>
					<div class="settings-key-input-row">
						<input
							v-model="keyInput"
							class="input settings-key-input"
							:type="keyVisible ? 'text' : 'password'"
							maxlength="128"
							placeholder="sk- 开头的百炼密钥"
							autocomplete="off"
							:disabled="keySaving"
							@keyup.enter="handleSaveKey()"
						/>
						<button
							class="icon-btn"
							type="button"
							:aria-label="keyVisible ? '隐藏密钥' : '显示密钥'"
							@click="keyVisible = !keyVisible"
						>
							{{ keyVisible ? '🙈' : '👁️' }}
						</button>
					</div>
					<p v-if="keyResult" class="settings-key-result">{{ keyResult }}</p>
					<div class="settings-key-actions">
						<button
							class="btn btn--green"
							type="button"
							:disabled="keySaving"
							@click="handleSaveKey()"
						>
							{{ keySaving ? '军师验钥匙中…' : '保存并实测 🔍' }}
						</button>
						<button v-if="keyConfigured" class="btn btn--mini" type="button" @click="keyEditing = false">
							取消
						</button>
					</div>
				</template>
			</section>

			<hr class="dashed-sep" />

			<!-- 区块③ 今日 AI 用量与共享额度 -->
			<section v-if="aiUsage" class="settings-section">
				<h3 class="section-title">AI 今日用量 📊</h3>
				<p class="settings-hint">
					普通对话：{{ aiUsage.usedToday.chatCalls }} 次（共享剩余 {{ aiUsage.remainingSharedQuota.chatCalls }}/{{ aiUsage.limits.dailyChatLimit }}） ·
					目标规划：{{ aiUsage.usedToday.planCalls }} 次（共享剩余 {{ aiUsage.remainingSharedQuota.planCalls }}/{{ aiUsage.limits.dailyPlanLimit }}） ·
					今日预估费用：¥{{ (aiUsage.usedToday.costFen / 100).toFixed(2) }}
				</p>
			</section>

			<hr class="dashed-sep" />

			<!-- 区块④ 意见反馈 -->
			<section class="settings-section">
				<h3 class="section-title">意见反馈 💬</h3>
				<label class="settings-field">
					<span class="settings-label">反馈类型</span>
					<select v-model="feedbackCategory" class="input">
						<option value="bug">功能异常</option>
						<option value="ai_quality">AI 生成质量</option>
						<option value="feature">产品建议</option>
						<option value="privacy">隐私与合规</option>
						<option value="other">其他</option>
					</select>
				</label>
				<label class="settings-field">
					<span class="settings-label">详细说明（≤1000 字）</span>
					<textarea
						v-model="feedbackContent"
						class="input"
						rows="3"
						maxlength="1000"
						placeholder="遇到什么问题，或希望军师怎么改进？"
					></textarea>
				</label>
				<button
					class="btn btn--blue settings-full"
					type="button"
					:disabled="feedbackBusy"
					@click="handleSubmitFeedback()"
				>
					{{ feedbackBusy ? '提交中…' : '提交反馈 📮' }}
				</button>
			</section>

			<hr class="dashed-sep" />

			<!-- 区块⑤ 隐私与账号管理 -->
			<section class="settings-section">
				<h3 class="section-title">隐私与账号安全 🛡️</h3>
				<p class="settings-hint">
					可随时导出全量个人数据、解除微信授权或永久注销账号。
					<a href="/privacy" target="_blank" rel="noopener noreferrer">查看《隐私政策》</a>
				</p>
				<div class="settings-key-actions">
					<button
						class="btn btn--mini btn--yellow"
						type="button"
						:disabled="exportingData"
						@click="handleExportData()"
					>
						{{ exportingData ? '导出中…' : '导出个人数据 📦' }}
					</button>
					<button
						class="btn btn--mini"
						type="button"
						:disabled="unbindingWx"
						@click="handleUnbindWechat()"
					>
						{{ unbindingWx ? '解绑中…' : '解除微信绑定 🔓' }}
					</button>
					<button
						class="btn btn--mini btn--pink"
						type="button"
						:disabled="deletingAccount"
						@click="handleDeleteAccount()"
					>
						{{ deletingAccount ? '注销中…' : '注销账号 🗑️' }}
					</button>
				</div>
			</section>
		</div>
	</aside>
</template>
