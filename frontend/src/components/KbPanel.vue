<script setup lang="ts">
import { onMounted, ref } from 'vue';

import { ApiError, isUnauthorizedError } from '@/api/client';
import { useKb } from '@/composables/useKb';
import { useProfile } from '@/composables/useProfile';
import { PdfExtractError, extractPdfChunks } from '@/utils/pdfExtract';
import { DocExtractError, extractTextChunks } from '@/utils/textExtract';
import { extractHtmlChunks } from '@/utils/htmlExtract';
import { extractDocxChunks } from '@/utils/docExtract';

import type { DocExtractResult } from '@/utils/textExtract';

import type { KbSource } from '@todo/shared';


const emit = defineEmits<{
	close: [];
	/** 普通失败/成功提示：外层统一走 MemeToast */
	error: [message: string];
	/** 401 登录失效：外层回登录态 */
	unauthorized: [];
	/** 402 无钥匙：外层打开设置中心配钥匙 */
	'open-settings': [];
}>();

const { items, loading, error, fetch, create, createBatch, remove } = useKb();



/* ---------------- 402/钥匙错误分流：逐字复刻 AiPanel fail() 语义 ---------------- */

/** 面板无内嵌引导卡：402 时标记钥匙缺失 + toast + 直接打开设置中心配钥匙 */
const { markAiKeyMissing } = useProfile();

function fail(err: unknown): void {
	if (isUnauthorizedError(err)) {
		emit('unauthorized');
		return;
	}
	if (err instanceof ApiError && err.code === 'AI_KEY_REQUIRED') {
		// 402 无钥匙：语义检索/入库都要钥匙，引导去设置中心配置（杜绝静默）
		markAiKeyMissing();
		emit('error', err.message || '知识库要军师钥匙，先去配一把 🔑');
		emit('open-settings');
		return;
	}
	if (err instanceof ApiError && err.code === 'AI_KEY_INVALID') {
		emit('error', '密钥被上游拒了，已失效或欠费，请到设置中心重配 🔑');
		return;
	}
	emit('error', err instanceof Error && err.message ? err.message : '知识库翻车了，稍后再试 🫠');
}

/* ---------------- 语义搜索 ---------------- */

const searchQuery = ref('');
const searching = ref(false);

async function handleSearch(): Promise<void> {
	const q = searchQuery.value.trim();
	searching.value = true;
	try {
		await fetch(q || undefined);
		if (q) emit('error', '军师翻遍了知识库 🔍');
	} catch (err) {
		fail(err);
	} finally {
		searching.value = false;
	}
}

function handleClearSearch(): void {
	searchQuery.value = '';
	void handleSearch();
}

/* ---------------- 手动添加（通道一：笔记） ---------------- */

const TITLE_MAX = 80;
const CONTENT_MAX = 2000;
const formTitle = ref('');
const formContent = ref('');
const formTitleError = ref('');
const formContentError = ref('');
const saving = ref(false);

function validateForm(): boolean {
	formTitleError.value = '';
	formContentError.value = '';
	let ok = true;
	if (formTitle.value.length > TITLE_MAX) {
		formTitleError.value = `标题太长，压到 ${TITLE_MAX} 字以内 📏`;
		ok = false;
	}
	const content = formContent.value.trim();
	if (!content) {
		formContentError.value = '先写点内容，知识库不收空头支票 📝';
		ok = false;
	} else if (content.length > CONTENT_MAX) {
		formContentError.value = `内容太长，删到 ${CONTENT_MAX} 字以内 📏`;
		ok = false;
	}
	return ok;
}

async function handleAddNote(): Promise<void> {
	if (!validateForm()) return;
	saving.value = true;
	try {
		const title = formTitle.value.trim();
		await create({
			title: title || undefined,
			content: formContent.value.trim(),
			source: 'note',
		});
		formTitle.value = '';
		formContent.value = '';
		emit('error', '这条经验已入库，军师收好了 📚');
	} catch (err) {
		// 409 内容重复：契约专属提示，其余走统一分流
		if (err instanceof ApiError && err.status === 409) {
			emit('error', '这条已经存过啦，军师记性好着呢 😅');
			return;
		}
		fail(err);
	} finally {
		saving.value = false;
	}
}


/* ---------------- PDF 导入（通道二） ---------------- */

const pdfBusy = ref(false);
const pdfStatus = ref('');

/** 选文件 → 逐页提取（进度回显）→ 切块批量入库；扫描件/超页/坏文件梗式拒收 */
async function handlePickPdf(event: Event): Promise<void> {
	const input = event.target as HTMLInputElement;
	const file = input.files?.[0];
	input.value = ''; // 允许重复选同一个文件
	if (!file || pdfBusy.value) return;
	pdfBusy.value = true;
	pdfStatus.value = `军师翻开《${file.name}》…`;
	try {
		const { chunks, emptyPages, truncated } = await extractPdfChunks(file, ({ page, totalPages }) => {
			pdfStatus.value = `军师啃到第 ${page}/${totalPages} 页…`;
		});
		if (emptyPages.length > 0) {
			emit('error', `第 ${emptyPages.join('、')} 页没抠出文字，已跳过 📄`);
		}
		pdfStatus.value = `抠出 ${chunks.length} 块，军师入库中…`;
		const result = await createBatch(
			chunks.map((content) => ({ content, source: 'pdf' as const, sourceRef: file.name })),
		);
		const dup = result.deduped > 0 ? `，${result.deduped} 块重复已跳过 😅` : '';
		const cut = truncated ? '，超出 20 块的尾巴没入库 🫣' : '';
		emit('error', `PDF 入库成功：${result.items.length} 块${dup}${cut} 📚`);
		pdfStatus.value = '';
	} catch (err) {
		pdfStatus.value = '';
		// 提取层的梗式拒收（扫描件/超页/坏文件）直接 toast，其余走统一分流
		if (err instanceof PdfExtractError) {
			emit('error', err.message);
			return;
		}
		fail(err);
	} finally {
		pdfBusy.value = false;
	}
}
/* ---------------- 更多文档导入（通道三：TXT/MD/HTML/DOCX/代码） ---------------- */

/** 接受的扩展名：文本族 + HTML + docx + 若干代码文件 */
const DOC_ACCEPT =
	'.txt,.md,.markdown,.html,.htm,.docx,.js,.mjs,.cjs,.ts,.tsx,.jsx,.vue,.py,.go,.rs,.java,.c,.h,.cpp,.cs,.rb,.php,.sh,.sql,.json,.yaml,.yml,.toml,.css,.scss';

const docBusy = ref(false);
const docStatus = ref('');

/** 按扩展名路由到对应提取器：docx→mammoth、html/htm→DOMParser、其余→纯文本族 */
function routeExtract(file: File): Promise<DocExtractResult> {
	const ext = (file.name.includes('.') ? file.name.split('.').pop()! : '').toLowerCase();
	if (ext === 'docx') return extractDocxChunks(file);
	if (ext === 'html' || ext === 'htm') return extractHtmlChunks(file);
	return extractTextChunks(file);
}

/** 选文件 → 本地分类型切块 → 批量入库（source 恒为 note，sourceRef=文件名）；坏文件/空文件梗式拒收 */
async function handlePickDoc(event: Event): Promise<void> {
	const input = event.target as HTMLInputElement;
	const file = input.files?.[0];
	input.value = ''; // 允许重复选同一个文件
	if (!file || docBusy.value) return;
	docBusy.value = true;
	docStatus.value = `军师翻开《${file.name}》…`;
	try {
		const { chunks, skipped } = await routeExtract(file);
		docStatus.value = `抠出 ${chunks.length} 块，军师入库中…`;
		const result = await createBatch(
			chunks.map((c) => ({
				title: c.title,
				content: c.content,
				source: 'note' as const,
				sourceRef: file.name,
			})),
		);
		const dup = result.deduped > 0 ? `，${result.deduped} 块重复已跳过 😅` : '';
		const cut = skipped && skipped > 0 ? `，超出 20 块的 ${skipped} 块没入库 🫣` : '';
		emit('error', `文档入库成功：${result.items.length} 块${dup}${cut} 📚`);
		docStatus.value = '';
	} catch (err) {
		docStatus.value = '';
		// 提取层梗式拒收（空文件/坏文件/伪 docx）直接 toast，绝不触网
		if (err instanceof DocExtractError) {
			emit('error', err.message);
			return;
		}
		// 409 内容重复：批量端点通常用 deduped 计数，这里兜底单条式 409 分流
		if (err instanceof ApiError && err.status === 409) {
			emit('error', '这份已经存过啦，军师记性好着呢 😅');
			return;
		}
		fail(err);
	} finally {
		docBusy.value = false;
	}
}

/* ---------------- 条目列表 ---------------- */

const sourceMeta: Record<KbSource, { label: string; cls: string }> = {
	note: { label: '手写笔记 📝', cls: 'kb-src--note' },
	pdf: { label: 'PDF 导入 📄', cls: 'kb-src--pdf' },
	task: { label: '任务沉淀 ✅', cls: 'kb-src--task' },
	image: { label: '识图入库 🖼️', cls: 'kb-src--image' },
};

/** 北京时间展示：后端存 ISO，本地格式化成 MM-DD HH:mm */
function formatTime(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return '';
	const p = (n: number): string => String(n).padStart(2, '0');
	return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function handleRemove(id: string): Promise<void> {
	if (!window.confirm('确定把这条知识清出库房？')) return;
	try {
		await remove(id);
		emit('error', '这条知识已清出库 🧹');
	} catch (err) {
		if (err instanceof ApiError && err.status === 404) {
			emit('error', '这条已不在库里，刷新看看 🔄');
			void fetch().catch((e: unknown) => fail(e));
			return;
		}
		fail(err);
	}
}

onMounted(() => {
	void fetch().catch((err: unknown) => fail(err));
});
</script>
<template>
	<div class="kb-mask" aria-hidden="true" @click="emit('close')"></div>

	<aside class="kb-panel" aria-label="知识库面板">
		<header class="kb-panel-head">
			<h2 class="kb-title">知识库 📚</h2>
			<button class="icon-btn kb-close" type="button" aria-label="关闭知识库面板" @click="emit('close')">
				✕
			</button>
		</header>

		<div class="kb-body">
			<!-- 语义搜索 -->
			<section class="kb-section">
				<div class="kb-search-row">
					<input
						v-model="searchQuery"
						class="input kb-search-input"
						type="search"
						placeholder="问问军师：知识库里有没有…"
						:disabled="searching"
						@keyup.enter="handleSearch()"
					/>
					<button class="btn btn--mini btn--blue" type="button" :disabled="searching" @click="handleSearch()">
						{{ searching ? '翻找中…' : '检索 🔍' }}
					</button>
					<button
						v-if="searchQuery"
						class="btn btn--mini"
						type="button"
						:disabled="searching"
						@click="handleClearSearch()"
					>
						清空
					</button>
				</div>
			</section>

			<!-- 手动添加（通道一：笔记） -->
			<section class="kb-section kb-form">
				<h3 class="section-title kb-form-title">记一笔 📝</h3>
				<label class="kb-field">
					<span class="kb-label">
						标题（可选）
						<span class="kb-count" :class="{ over: formTitle.length > TITLE_MAX }">
							{{ formTitle.length }}/{{ TITLE_MAX }}
						</span>
					</span>
					<input
						v-model="formTitle"
						class="input"
						:maxlength="TITLE_MAX"
						placeholder="给这条知识起个名，不起也行"
						:disabled="saving"
					/>
					<span v-if="formTitleError" class="kb-field-error">{{ formTitleError }}</span>
				</label>
				<label class="kb-field">
					<span class="kb-label">
						内容（必填）
						<span class="kb-count" :class="{ over: formContent.length > CONTENT_MAX }">
							{{ formContent.length }}/{{ CONTENT_MAX }}
						</span>
					</span>
					<textarea
						v-model="formContent"
						class="input kb-textarea"
						rows="5"
						:maxlength="CONTENT_MAX"
						placeholder="经验、结论、备忘…军师拆解时会随手翻这里"
						:disabled="saving"
					></textarea>
					<span v-if="formContentError" class="kb-field-error">{{ formContentError }}</span>
				</label>
				<button class="btn btn--yellow kb-full" type="button" :disabled="saving" @click="handleAddNote()">
					{{ saving ? '军师入库中…' : '存进知识库 📥' }}
				</button>
			</section>

						<!-- PDF 导入（通道二） -->
			<section class="kb-section kb-form">
				<h3 class="section-title kb-form-title">搬个 PDF 📄</h3>
				<label class="ai-pick" :class="{ busy: pdfBusy }">
					<input
						type="file"
						accept="application/pdf"
						hidden
						:disabled="pdfBusy"
						@change="handlePickPdf($event)"
					/>
					<span v-if="pdfStatus" class="kb-pdf-status">{{ pdfStatus }}</span>
					<span v-else class="ai-pick-text">📄 点这里交 PDF（≤30 页，本地抠字，绝不上传）</span>
				</label>
			</section>
			<!-- 更多文档导入（通道三） -->
			<section class="kb-section kb-form">
				<h3 class="section-title kb-form-title">更多文档 📄</h3>
				<label class="ai-pick" :class="{ busy: docBusy }">
					<input
						type="file"
						:accept="DOC_ACCEPT"
						hidden
						:disabled="docBusy"
						@change="handlePickDoc($event)"
					/>
					<span v-if="docStatus" class="kb-pdf-status">{{ docStatus }}</span>
					<span v-else class="ai-pick-text">📄 TXT / MD / HTML / DOCX / 代码（本地切块，绝不上传）</span>
				</label>
			</section>
<hr class="dashed-sep" />

			<!-- 条目列表 -->
			<section class="kb-section">
				<h3 class="section-title kb-form-title">库里的存货（{{ items.length }}）</h3>
				<p v-if="loading" class="kb-empty">牛马正在狂奔加载… 🏃💨</p>
				<p v-else-if="error" class="kb-empty kb-empty--err">💥 {{ error }}</p>
				<p v-else-if="items.length === 0" class="kb-empty">
					知识库空空如也，先搬点砖进来 🧱
				</p>
				<ul v-else class="kb-list">
					<li v-for="item in items" :key="item.id" class="kb-card">
						<div class="kb-card-head">
							<span class="badge kb-src" :class="sourceMeta[item.source].cls">
								{{ sourceMeta[item.source].label }}
							</span>
							<span class="kb-time">{{ formatTime(item.createdAt) }}</span>
							<button
								class="icon-btn kb-del"
								type="button"
								aria-label="删除这条知识"
								@click="handleRemove(item.id)"
							>
								🗑️
							</button>
						</div>
						<h4 v-if="item.title" class="kb-card-title">{{ item.title }}</h4>
						<p class="kb-card-content">{{ item.content }}</p>
						<p v-if="item.sourceRef" class="kb-card-ref">🔗 {{ item.sourceRef }}</p>
					</li>
				</ul>
			</section>
		</div>
	</aside>
</template>
