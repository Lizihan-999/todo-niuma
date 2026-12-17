<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';

import type { Priority, Task } from '@todo/shared';

import { aiApi, ApiError, isUnauthorizedError, kbApi } from '@/api/client';
import { useAiDrafts } from '@/composables/useAiDrafts';
import { useProfile } from '@/composables/useProfile';
import { compressImage } from '@/utils/imageCompress';

const props = defineProps<{
	/** 当前账号全部任务：军师排班卡片按 id 反查标题用 */
	tasks: Task[];
	/** 军师排班是否生效中：面板展示"切排序即还原"提示 */
	aiRankingActive: boolean;
}>();

const emit = defineEmits<{
	close: [];
	/** 批量入库成功：外层刷新列表 + 弹梗语 */
	imported: [count: number];
	/** 照此执行：外层应用 AI 排名 */
	'apply-ranking': [ids: string[]];
	/** 普通失败：外层走 MemeToast */
	error: [message: string];
	/** 401 登录失效：外层回登录态 */
	unauthorized: [];
	/** 引导卡「去设置中心」：外层打开设置抽屉 */
	'open-settings': [];
}>();

/* ---------------- 无钥匙引导卡（二期：自带百炼 Key） ---------------- */

const { profile, fetchProfile, setApiKey, markAiKeyMissing } = useProfile();

/** 引导卡可见性：档案就绪且未配置钥匙；配置成功后自动消失 */
const keyGuideVisible = computed(() => profile.value !== null && !profile.value.aiKey.configured);

/* 引导卡可见时三张主操作按钮置灰：仍接收点击用于聚焦引导（不静默、不发注定 402 的请求） */
const guideRef = ref<HTMLElement | null>(null);
const guideFlash = ref(false);

/** 没钥匙时拦截主操作：聚焦高亮引导卡 + toast 提醒；返回 true 表示拦截 */
function guardKey(): boolean {
	if (!keyGuideVisible.value) return false;
	emit('error', '先给军师钥匙再开工 🔑');
	nextTick(() => {
		guideRef.value?.scrollIntoView({ behavior: 'smooth', block: 'center' });
	});
	guideFlash.value = true;
	window.setTimeout(() => {
		guideFlash.value = false;
	}, 1200);
	return true;
}

const guideKeyInput = ref('');
const guideKeyVisible = ref(false);
const guideKeySaving = ref(false);
const guideKeyError = ref('');

/** 引导卡内嵌保存：后端实测通过才生效，成功后 profile 更新 → 引导卡消失；失败必回显错误 */
async function handleGuideSaveKey(): Promise<void> {
	// 按钮不设禁用态：空输入也要即时回显提示，杜绝“点了没反应”
	const key = guideKeyInput.value.trim();
	if (!key) {
		guideKeyError.value = '先贴上密钥，军师才能开工 🔑';
		return;
	}
	guideKeySaving.value = true;
	guideKeyError.value = '';
	try {
		const info = await setApiKey(key);
		guideKeyInput.value = '';
		emit('error', `钥匙已上岗（${info.masked ?? '已配置'}），军师开工 🔑`);
	} catch (err) {
		if (isUnauthorizedError(err)) {
			emit('unauthorized');
			return;
		}
		if (err instanceof ApiError && err.status === 400) guideKeyError.value = '密钥无效，去百炼控制台核对一下 🔍';
		else if (err instanceof ApiError && err.status === 502) guideKeyError.value = '连不上百炼，稍后再试 🌪️';
		else if (err instanceof ApiError && err.status === 503) guideKeyError.value = '服务端没配加密密钥，钥匙没处放 🔧';
		else guideKeyError.value = err instanceof Error && err.message ? err.message : '钥匙交接翻车了 🫠';
	} finally {
		guideKeySaving.value = false;
	}
}

/** 统一错误出口：401 回登录态；402/钥匙失效走引导/重配提示，其余梗语 toast */
function fail(err: unknown): void {
	if (isUnauthorizedError(err)) {
		emit('unauthorized');
		return;
	}
	if (err instanceof ApiError && err.code === 'AI_KEY_REQUIRED') {
		// 402 无钥匙：切引导卡 + 可见提示 + 聚焦高亮（杜绝静默；401 登录失效不会进这里）
		markAiKeyMissing();
		emit('error', err.message || '军师没钥匙，先配一把 🔑');
		guardKey();
		return;
	}
	if (err instanceof ApiError && err.code === 'AI_KEY_INVALID') {
		emit('error', '密钥被上游拒了，已失效或欠费，请到设置中心重配 🔑');
		return;
	}
	emit('error', err instanceof Error && err.message ? err.message : '军师翻车了，稍后再试 🫠');
}

/* ---------------- 模型选择（持久化到 localStorage） ---------------- */

const MODEL_STORAGE_KEY = 'niuma-ai-models';

const textOptions = ref<string[]>([]);
const visionOptions = ref<string[]>([]);
const textModel = ref('');
const visionModel = ref('');
const modelsReady = ref(false);

function readStoredModels(): { text?: string; vision?: string } {
	try {
		const raw = localStorage.getItem(MODEL_STORAGE_KEY);
		const obj: unknown = raw ? JSON.parse(raw) : null;
		return obj !== null && typeof obj === 'object' ? (obj as { text?: string; vision?: string }) : {};
	} catch {
		return {};
	}
}

onMounted(async () => {
	// 引导卡可见性依赖档案单例：打开面板时若档案未就绪补拉一次（失败不阻断军师，兜底靠 402 引导卡）
	if (!profile.value) {
		fetchProfile().catch(() => {});
	}
	try {
		const catalog = await aiApi.models();
		textOptions.value = catalog.text.options;
		visionOptions.value = catalog.vision.options;
		// 存储值必须在白名单内，否则回落默认档（后端额度切换时默认档会变）
		const stored = readStoredModels();
		textModel.value =
			typeof stored.text === 'string' && catalog.text.options.includes(stored.text)
				? stored.text
				: catalog.text.default;
		visionModel.value =
			typeof stored.vision === 'string' && catalog.vision.options.includes(stored.vision)
				? stored.vision
				: catalog.vision.default;
		modelsReady.value = true;
	} catch (err) {
		// 模型清单拉不到不阻断使用：不传 model，走后端默认档
		if (isUnauthorizedError(err)) emit('unauthorized');
	}
});

// 选项就绪后才开始持久化，避免把空值写进 localStorage
watch([textModel, visionModel], () => {
	if (!modelsReady.value) return;
	try {
		localStorage.setItem(MODEL_STORAGE_KEY, JSON.stringify({ text: textModel.value, vision: visionModel.value }));
	} catch {
		// 存储写满等小概率失败：忽略，下次再存
	}
});

function textModelParam(): string | undefined {
	return textModel.value || undefined;
}

function visionModelParam(): string | undefined {
	return visionModel.value || undefined;
}

/* ---------------- Tab 与草稿 ---------------- */

type AiTab = 'text' | 'image' | 'rank';
const tab = ref<AiTab>('text');

const {
	drafts,
	reply,
	dropped,
	submitting,
	submittable,
	load: loadDrafts,
	setTitle,
	setPriority,
	setDueDate,
	toggleChecked,
	remove: removeDraft,
	stamp,
	isCurrent,
	submitChecked,
} = useAiDrafts();

const priorityOptions: Array<{ value: Priority; label: string }> = [
	{ value: 'high', label: '高' },
	{ value: 'medium', label: '中' },
	{ value: 'low', label: '低' },
];

/* ---------------- 嘴上说说（文本拆解） ---------------- */

const TEXT_MAX = 2000;
const textInput = ref('');
const parsing = ref(false);

async function handleParseText(): Promise<void> {
	if (guardKey()) return;
	const text = textInput.value.trim();
	if (!text) {
		emit('error', '先说点什么，军师才能拆活 🗣️');
		return;
	}
	parsing.value = true;
	// 修复(p3) 代际守卫：await 前取代际，期间账号切换（清零推进代际）则返回后整体丢弃，不写回单例
	const gen = stamp();
	try {
		const result = await aiApi.parseText({ text, model: textModelParam() });
		if (!isCurrent(gen)) return;
		loadDrafts(result.items, result.reply, result.dropped);
		textInput.value = '';
		if (result.items.length === 0) emit('error', '军师没从里面拆出活来，换个说法再试 🤔');
	} catch (err) {
		fail(err);
	} finally {
		parsing.value = false;
	}
}

/* ---------------- 有图有真相（识图） ---------------- */

const imagePreview = ref('');
const imageDataUrl = ref('');
const imageBusy = ref(false);
/** 三期：最近一次识图读出的文字全文（非空才亮「存入知识库」按钮）；后端加性字段，容忍缺失 */
const lastReadText = ref('');
/** 三期：识图文字入库进行中 */
const kbSavingText = ref(false);

async function handlePickImage(event: Event): Promise<void> {
	const input = event.target as HTMLInputElement;
	const file = input.files?.[0];
	input.value = ''; // 允许重复选同一张图
	if (!file) return;
	imagePreview.value = '';
	imageDataUrl.value = '';
	// 三期：换图即作废上一张的识图文字，杜绝旧 readText 误入库
	lastReadText.value = '';
	imageBusy.value = true;
	try {
		const dataUrl = await compressImage(file);
		imageDataUrl.value = dataUrl;
		imagePreview.value = dataUrl;
	} catch (err) {
		fail(err);
	} finally {
		imageBusy.value = false;
	}
}

async function handleParseImage(): Promise<void> {
	if (guardKey()) return;
	if (!imageDataUrl.value) {
		emit('error', '先交一张图，军师才能开眼 👀');
		return;
	}
	imageBusy.value = true;
	// 修复(p3) 代际守卫：同文本拆解，跨账号的迟到识图结果一律丢弃
	const gen = stamp();
	try {
		const result = await aiApi.parseImage({ image: imageDataUrl.value, model: visionModelParam() });
		if (!isCurrent(gen)) return;
		loadDrafts(result.items, result.reply, result.dropped);
		// 三期加性字段：后端可能不回 readText；非空才亮「存入知识库」按钮
		lastReadText.value =
			typeof result.readText === 'string' && result.readText.trim() ? result.readText.trim() : '';
		imagePreview.value = '';
		imageDataUrl.value = '';
		if (result.items.length === 0) emit('error', '军师看图没拆出活来，换张再试 🖼️');
	} catch (err) {
		fail(err);
	} finally {
		imageBusy.value = false;
	}
}

/** 知识库单条内容长度上限（后端 kb-validate 同款，前端先行裁剪避免注定 400） */
const KB_CONTENT_MAX = 2000;

/** 三期·图片文字入库：把识图读出的全文存进知识库（仅 readText 非空时按钮可见） */
async function handleSaveReadText(): Promise<void> {
	const raw = lastReadText.value;
	if (!raw) return;
	// 修复(p3)：识图全文无长度约束——入库前裁到知识库上限，截断时成功提示注明
	const truncated = raw.length > KB_CONTENT_MAX;
	const content = raw.slice(0, KB_CONTENT_MAX);
	kbSavingText.value = true;
	try {
		await kbApi.create({ source: 'image', content });
		emit(
			'error',
			truncated
				? `图上文字已存进知识库（超长已截取前 ${KB_CONTENT_MAX} 字），军师又攒一笔 📚`
				: '图上文字已存进知识库，军师又攒一笔 📚',
		);
	} catch (err) {
		// 409 内容重复：给「存过啦」类提示，其余走统一分流（402 钥匙引导/401 回登录态）
		if (err instanceof ApiError && err.status === 409) {
			emit('error', '这条已经存过啦，军师记性好着呢 😅');
			return;
		}
		fail(err);
	} finally {
		kbSavingText.value = false;
	}
}

/* ---------------- 军师排班 ---------------- */

const ranking = ref<Array<{ id: string; reason: string }>>([]);
const rankTruncated = ref(false);
const rankingLoading = ref(false);

const titleById = computed(() => new Map(props.tasks.map((t) => [t.id, t.title])));

async function handleRank(): Promise<void> {
	if (guardKey()) return;
	rankingLoading.value = true;
	ranking.value = [];
	rankTruncated.value = false;
	try {
		const result = await aiApi.rank({ model: textModelParam() });
		ranking.value = result.ranking;
		rankTruncated.value = result.truncated;
		if (result.ranking.length === 0) emit('error', '没有未完成的活，军师无班可排 🏖️');
	} catch (err) {
		fail(err);
	} finally {
		rankingLoading.value = false;
	}
}

function applyRanking(): void {
	if (ranking.value.length === 0) return;
	emit('apply-ranking', ranking.value.map((r) => r.id));
}

/* ---------------- 一键上架 ---------------- */

async function handleSubmitDrafts(): Promise<void> {
	// 修复(p3)：上架只调 taskApi.batch，不消费 AI 钥匙——不挂钥匙锁（删除钥匙不得锁死既有草稿）；
	// 跨账号残留草稿由 useAiDrafts 代际守卫覆盖，无需在此拦截
	try {
		const count = await submitChecked();
		if (count > 0) {
			emit('imported', count);
		} else {
			emit('error', '没有可上架的草稿：勾几条标题非空的吧 ✅');
		}
	} catch (err) {
		fail(err);
	}
}
</script>

<template>
	<div class="ai-mask" aria-hidden="true" @click="emit('close')"></div>

	<aside class="ai-panel" aria-label="牛马军师面板">
		<header class="ai-panel-head">
			<h2 class="ai-title">牛马军师 🧠</h2>
			<button class="icon-btn ai-close" type="button" aria-label="关闭军师面板" @click="emit('close')">
				✕
			</button>
		</header>

		<!-- 无钥匙引导卡：军师要你自己的钥匙；配置成功后自动消失；被拦截操作时聚焦高亮 -->
		<section v-if="keyGuideVisible" ref="guideRef" class="ai-keyguide" :class="{ flash: guideFlash }">
			<h3 class="ai-keyguide-title">军师要你自己的钥匙 🔑</h3>
			<p class="ai-keyguide-text">
				二期起军师拆解/识图/排班走你的百炼额度：贴上 sk- 密钥即时验证、加密存放，或去设置中心统一管理。
			</p>
			<div class="ai-keyguide-input-row">
				<input
					v-model="guideKeyInput"
					class="input ai-keyguide-input"
					:type="guideKeyVisible ? 'text' : 'password'"
					maxlength="128"
					placeholder="sk- 开头的百炼密钥"
					autocomplete="off"
					:disabled="guideKeySaving"
					@keyup.enter="handleGuideSaveKey()"
				/>
				<button
					class="icon-btn"
					type="button"
					:aria-label="guideKeyVisible ? '隐藏密钥' : '显示密钥'"
					@click="guideKeyVisible = !guideKeyVisible"
				>
					{{ guideKeyVisible ? '🙈' : '👁️' }}
				</button>
			</div>
			<p v-if="guideKeyError" class="ai-keyguide-error">{{ guideKeyError }}</p>
			<div class="ai-keyguide-actions">
				<button
					class="btn btn--green"
					type="button"
					:disabled="guideKeySaving"
					@click="handleGuideSaveKey()"
				>
					{{ guideKeySaving ? '军师验钥匙中…' : '保存开工 🔍' }}
				</button>
				<button class="btn btn--mini btn--blue" type="button" @click="emit('open-settings')">
					去设置中心 ⚙️
				</button>
			</div>
		</section>

		<div class="ai-models">
			<label class="ai-model">
				<span class="ai-model-label">📝 文本模型</span>
				<select v-model="textModel" class="ai-select" :disabled="!modelsReady">
					<option v-for="m in textOptions" :key="m" :value="m">{{ m }}</option>
				</select>
			</label>
			<label class="ai-model">
				<span class="ai-model-label">👁️ 视觉模型</span>
				<select v-model="visionModel" class="ai-select" :disabled="!modelsReady">
					<option v-for="m in visionOptions" :key="m" :value="m">{{ m }}</option>
				</select>
			</label>
			<p class="ai-model-hint">额度紧张时换个档位再试，军师不挑 🍚</p>
		</div>

		<nav class="ai-tabs" role="tablist" aria-label="军师功能">
			<button type="button" class="ai-tab" role="tab" :class="{ active: tab === 'text' }" @click="tab = 'text'">
				嘴上说说
			</button>
			<button type="button" class="ai-tab" role="tab" :class="{ active: tab === 'image' }" @click="tab = 'image'">
				有图有真相
			</button>
			<button type="button" class="ai-tab" role="tab" :class="{ active: tab === 'rank' }" @click="tab = 'rank'">
				军师排班
			</button>
		</nav>

		<div class="ai-body">
			<!-- 嘴上说说 -->
			<section v-if="tab === 'text'" class="ai-section">
				<textarea
					v-model="textInput"
					class="input ai-textarea"
					rows="6"
					maxlength="2000"
					placeholder="把碎碎念倒进来：'明天交周报，周三前给客户回邮件，还有牙医预约…'"
				></textarea>
				<div class="ai-text-foot">
					<span class="ai-count" :class="{ over: textInput.length >= TEXT_MAX }">
						{{ textInput.length }}/{{ TEXT_MAX }}
					</span>
					<button
						class="btn btn--yellow"
						:class="{ 'btn--keylocked': keyGuideVisible }"
						type="button"
						:disabled="parsing"
						@click="handleParseText()"
					>
						{{ parsing ? '军师掐指一算…' : '军师拆活 🧨' }}
					</button>
				</div>
			</section>

			<!-- 有图有真相 -->
			<section v-else-if="tab === 'image'" class="ai-section">
				<label class="ai-pick" :class="{ busy: imageBusy }">
					<input
						type="file"
						accept="image/jpeg,image/png"
						hidden
						:disabled="imageBusy"
						@change="handlePickImage($event)"
					/>
					<span v-if="!imagePreview" class="ai-pick-text">
						📷 点这里交图（JPEG/PNG，≤3MB）
					</span>
					<img v-else class="ai-thumb" :src="imagePreview" alt="待识别图片预览" />
				</label>
				<button
					class="btn btn--blue ai-full"
					:class="{ 'btn--keylocked': keyGuideVisible }"
					type="button"
					:disabled="imageBusy || !imageDataUrl"
					@click="handleParseImage()"
				>
					{{ imageBusy ? '军师开眼读图中…' : '军师识图 🔍' }}
				</button>
				<!-- 三期：识图读出文字（readText 非空）时提供一键存入知识库 -->
				<button
					v-if="lastReadText"
					class="btn btn--green ai-full"
					type="button"
					:disabled="kbSavingText"
					@click="handleSaveReadText()"
				>
					{{ kbSavingText ? '军师誊抄入库中…' : '存入知识库 📚' }}
				</button>
			</section>

			<!-- 军师排班 -->
			<section v-else class="ai-section">
				<p v-if="aiRankingActive" class="ai-rank-active">🪄 军师排班生效中，切排序即还原</p>
				<button
					class="btn btn--pink ai-full"
					:class="{ 'btn--keylocked': keyGuideVisible }"
					type="button"
					:disabled="rankingLoading"
					@click="handleRank()"
				>
					{{ rankingLoading ? '军师掐指一算…' : '军师排个序 🎲' }}
				</button>
				<p v-if="rankTruncated" class="ai-rank-note">
					活太多（&gt;60 条），军师只排了最要紧的前 60 条 🧮
				</p>
				<ol v-if="ranking.length" class="rank-list">
					<li class="rank-card">
						<p class="rank-reason">🏷️ AI 生成内容 · 请核实后采纳</p>
					</li>
					<li v-for="(entry, idx) in ranking" :key="entry.id" class="rank-card">
						<span class="rank-no">{{ idx + 1 }}</span>
						<div class="rank-body">
							<p class="rank-title">{{ titleById.get(entry.id) ?? '（这活已不在列表）' }}</p>
							<p class="rank-reason">{{ entry.reason }}</p>
						</div>
					</li>
				</ol>
				<button
					v-if="ranking.length"
					class="btn btn--green ai-full"
					type="button"
					@click="applyRanking()"
				>
					照此执行 🫡
				</button>
			</section>

			<!-- 草稿清单：拆解/识图共用 -->
			<section v-if="tab !== 'rank' && drafts.length" class="ai-section ai-drafts">
				<hr class="dashed-sep" />
				<div class="ai-draft-head">
					<h3 class="section-title">军师拆出的活（{{ drafts.length }}）</h3>
					<span class="badge">AI 生成内容 · 请核实</span>
				</div>
				<p v-if="reply" class="ai-reply">💬 {{ reply }}</p>
				<p v-if="dropped > 0" class="ai-dropped">⚠️ 另有 {{ dropped }} 条军师没看懂，已丢弃</p>

				<ul class="draft-list">
					<li v-for="draft in drafts" :key="draft.key" class="draft-card" :class="{ off: !draft.checked }">
						<button
							type="button"
							class="check-big draft-check"
							:class="{ checked: draft.checked }"
							:aria-label="draft.checked ? '取消勾选该草稿' : '勾选该草稿'"
							@click="toggleChecked(draft.key)"
						>
							{{ draft.checked ? '✓' : '' }}
						</button>
						<div class="draft-body">
							<input
								class="input draft-title"
								:value="draft.title"
								placeholder="活的名字"
								@input="setTitle(draft.key, ($event.target as HTMLInputElement).value)"
							/>
							<p v-if="draft.description" class="draft-desc">{{ draft.description }}</p>
							<div class="draft-meta">
								<select
									class="ai-select draft-priority"
									:value="draft.priority"
									aria-label="草稿优先级"
									@change="
										setPriority(draft.key, ($event.target as HTMLSelectElement).value as Priority)
									"
								>
									<option v-for="p in priorityOptions" :key="p.value" :value="p.value">
										{{ p.label }}优先级
									</option>
								</select>
								<input
									type="date"
									class="input draft-due"
									:value="draft.dueDate ?? ''"
									aria-label="草稿截止日期"
									@change="setDueDate(draft.key, ($event.target as HTMLInputElement).value)"
								/>
								<button type="button" class="icon-btn" aria-label="移除该草稿" @click="removeDraft(draft.key)">
									🗑
								</button>
							</div>
						</div>
					</li>
				</ul>

				<button
					v-if="drafts.length"
					class="btn btn--green ai-full"
					type="button"
					:disabled="submitting"
					@click="handleSubmitDrafts()"
				>
					{{ submitting ? '军师搬运中…' : `一键上架（${submittable.length}）📦` }}
				</button>
			</section>
		</div>
	</aside>
</template>
