<script setup lang="ts">
import { ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { ApiError, getAdapter, isUnauthorizedError } from '@todo/api-core';
import type { AiDraftTask, AiParseResult, KbBatchResult, KbItem } from '@todo/api-core';

import MemeToast from '@/components/MemeToast.vue';
import PrivacyDialog from '@/components/PrivacyDialog.vue';
import { useAuth } from '@/composables/useAuth';
import { useKb } from '@/composables/useKb';
import { useProfile } from '@/composables/useProfile';
import { badgeOf } from '@/utils/kbBadge';
import { compressImage } from '@/utils/imageCompress';
import { safeSlice } from '@/utils/safeSlice';
import { DocExtractError, extractTextChunks } from '@/utils/textExtract';

/* ---------------- 契约配额 ---------------- */

const TITLE_MAX = 80;
const CONTENT_MAX = 2000;
/** 摘要折叠阈值：超过就截断 + 展开按钮 */
const SNIPPET_MAX = 96;

/* ---------------- 全局态 ---------------- */

const { items, loading, error, fetch, create, createBatch, remove } = useKb();
const { user, checkSession, markLoggedOut } = useAuth();
const { markAiKeyMissing } = useProfile();

const toastMessage = ref('');
const toastKey = ref(0);

function say(message: string): void {
  toastMessage.value = message;
  toastKey.value += 1;
}

function sessionExpired(): void {
  markLoggedOut();
  say('登录已失效，先回首页打卡 🕐');
  goLogin();
}

/** 回首页（tabBar 页只能 switchTab）：未登录闸门与 401 分流共用 */
function goLogin(): void {
  uni.switchTab({ url: '/pages/index/index' });
}

/** 402/钥匙失效：弹窗引导去分包设置页配钥匙（杜绝静默） */
function offerKeySetup(): void {
  uni.showModal({
    title: '军师要钥匙 🔑',
    content: '知识库检索/入库要你自己的百炼密钥，现在去配一把？',
    confirmText: '去配钥匙',
    cancelText: '先不',
    success: (res) => {
      if (res.confirm) uni.navigateTo({ url: '/subpkg-settings/apikey' });
    },
  });
}

/** 统一错误出口：401 回登录态、402 引导配钥匙、其余梗语 toast */
function fail(err: unknown): void {
  if (isUnauthorizedError(err)) {
    sessionExpired();
    return;
  }
  if (err instanceof ApiError && err.code === 'AI_KEY_REQUIRED') {
    markAiKeyMissing();
    say(err.message || '知识库要军师钥匙，先去配一把 🔑');
    offerKeySetup();
    return;
  }
  if (err instanceof ApiError && err.code === 'AI_KEY_INVALID') {
    markAiKeyMissing();
    say('密钥被上游拒了，已失效或欠费，去重配一把 🔑');
    offerKeySetup();
    return;
  }
  if (err instanceof ApiError && err.status === 409) {
    say('这条已经存过啦，军师记性好着呢 😅');
    return;
  }
  say(err instanceof Error && err.message ? err.message : '知识库翻车了，稍后再试 🫠');
}

/* ---------------- 三条入库通道 ---------------- */

type KbTab = 'note' | 'file' | 'image';
const tab = ref<KbTab>('note');

/* ---------------- 语义搜索 ---------------- */

const searchQuery = ref('');
const searching = ref(false);
/** 检索态下顶部挂一条横幅，避免用户以为列表被清空 */
const searchActive = ref(false);

async function handleSearch(): Promise<void> {
  const q = searchQuery.value.trim();
  searching.value = true;
  try {
    await fetch(q || undefined);
    searchActive.value = q !== '';
    if (q) say(items.value.length > 0 ? `军师翻出 ${items.value.length} 条 🔍` : '军师翻了个底朝天，没找到 🫥');
  } catch (err) {
    fail(err);
  } finally {
    searching.value = false;
  }
}

function handleClearSearch(): void {
  searchQuery.value = '';
  searchActive.value = false;
  void handleSearch();
}

/* ---------------- 通道一：手写笔记 ----------------
 * 契约说明：kbApi 只有 list / create / createBatch / remove，后端根本没开笔记更新接口，
 * 所以「编辑」只发生在入库之前（表单里随便改）；已入库的笔记只能删了重写。
 */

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
    uni.vibrateShort({ type: 'light', fail: () => {} });
    say('这条经验已入库，军师收好了 📚');
  } catch (err) {
    fail(err);
  } finally {
    saving.value = false;
  }
}

/* ---------------- 通道二：文件入库 ---------------- */

interface PickedFile {
  path: string;
  name: string;
  size: number;
}

const DOC_EXTENSIONS = ['.pdf', '.docx', '.txt', '.md'];

const fileBusy = ref(false);
const fileStatus = ref('');
const pickedFile = ref<PickedFile | null>(null);

/** 从临时路径兜底出文件名（wx 不总回 name 字段） */
function basenameOf(path: string): string {
  const clean = path.split('?')[0];
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || '未命名文件';
}

function pickDocFile(): Promise<PickedFile | null> {
  return new Promise((resolve, reject) => {
    const normalizeFiles = (res: {
      tempFilePaths?: string[] | string;
      tempFiles?: Array<{ path?: string; name?: string; size?: number }> | { path?: string; name?: string; size?: number };
    }): void => {
      const paths = Array.isArray(res.tempFilePaths)
        ? res.tempFilePaths
        : res.tempFilePaths
          ? [res.tempFilePaths]
          : [];
      const files = Array.isArray(res.tempFiles)
        ? res.tempFiles
        : res.tempFiles
          ? [res.tempFiles]
          : [];
      const first = files[0];
      const path = first?.path ?? paths[0];
      if (!path) {
        resolve(null);
        return;
      }
      resolve({ path, name: first?.name ?? basenameOf(path), size: first?.size ?? 0 });
    };
    const handleFail = (err: unknown): void => {
      const msg = (err as { errMsg?: string })?.errMsg ?? '';
      if (msg.includes('cancel')) {
        resolve(null);
        return;
      }
      reject(new Error(msg || '选文件翻车了'));
    };

    const wxRuntime = (globalThis as { wx?: { chooseMessageFile?: (opts: Record<string, unknown>) => void } }).wx;
    if (wxRuntime && typeof wxRuntime.chooseMessageFile === 'function') {
      wxRuntime.chooseMessageFile({
        count: 1,
        type: 'file',
        extension: DOC_EXTENSIONS,
        success: normalizeFiles,
        fail: handleFail,
      });
      return;
    }

    if (typeof uni.chooseFile === 'function') {
      uni.chooseFile({
        count: 1,
        type: 'all',
        extension: DOC_EXTENSIONS,
        success: normalizeFiles,
        fail: handleFail,
      });
      return;
    }

    reject(new Error('当前运行环境不支持文档选择'));
  });
}

async function handlePickFile(): Promise<void> {
  if (fileBusy.value) return;
  try {
    const picked = await pickDocFile();
    if (!picked) return;
    pickedFile.value = picked;
    fileStatus.value = '';
  } catch (err) {
    fail(err);
  }
}

/** 上传结果统一转 ApiError：statusCode ≥400 时后端 body 是 { error, code? } */
function assertUpload(result: { statusCode: number; data: unknown }, fallback: string): void {
  if (result.statusCode < 400) return;
  const body = result.data as { error?: string; code?: string } | undefined;
  throw new ApiError(body?.error ?? `${fallback}（${result.statusCode}）`, result.statusCode, body?.code);
}

/** 后端代解：PDF/DOCX/TXT/MD 直接上传 /api/kb/upload，服务端抠字 + 切块 + 向量化 */
async function handleUploadFile(): Promise<void> {
  const file = pickedFile.value;
  if (!file || fileBusy.value) return;
  fileBusy.value = true;
  fileStatus.value = `《${file.name}》寄往云端，军师代解中…`;
  try {
    const result = await getAdapter().upload('/api/kb/upload', file.path, 'file');
    assertUpload(result, '文件上传失败');
    const batch = result.data as KbBatchResult;
    const dup = batch.deduped > 0 ? `，${batch.deduped} 块重复已跳过 😅` : '';
    fileStatus.value = '';
    pickedFile.value = null;
    uni.vibrateShort({ type: 'light', fail: () => {} });
    say(`文件入库成功：${batch.items.length} 块${dup} 📚`);
    await fetch(searchQuery.value.trim() || undefined);
  } catch (err) {
    fileStatus.value = '';
    fail(err);
  } finally {
    fileBusy.value = false;
  }
}

/** 本地切块：TXT/MD 在手机里就地拆解后批量入库，原文绝不上传 */
async function handleLocalExtract(): Promise<void> {
  const file = pickedFile.value;
  if (!file || fileBusy.value) return;
  fileBusy.value = true;
  fileStatus.value = `军师就地翻开《${file.name}》…`;
  try {
    const { chunks, skipped } = await extractTextChunks(file.path, file.name);
    fileStatus.value = `抠出 ${chunks.length} 块，入库中…`;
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
    fileStatus.value = '';
    pickedFile.value = null;
    uni.vibrateShort({ type: 'light', fail: () => {} });
    say(`文档入库成功：${result.items.length} 块${dup}${cut} 📚`);
  } catch (err) {
    fileStatus.value = '';
    // 提取层梗式拒收（空文件/读不出）直接 toast，绝不触网
    if (err instanceof DocExtractError) {
      say(err.message);
      return;
    }
    fail(err);
  } finally {
    fileBusy.value = false;
  }
}

/* ---------------- 通道三：图片入库 ---------------- */

const imgBusy = ref(false);
const imgStatus = ref('');
const imgPath = ref('');
const imgReply = ref('');
const imgReadText = ref('');
const imgItems = ref<AiDraftTask[]>([]);
const kbSavingText = ref(false);

function pickImage(): Promise<string | null> {
  return new Promise((resolve, reject) => {
    uni.chooseImage({
      count: 1,
      sizeType: ['compressed'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        const paths = Array.isArray(res.tempFilePaths) ? res.tempFilePaths : [res.tempFilePaths];
        resolve(paths[0] ?? null);
      },
      fail: (err) => {
        const msg = (err as { errMsg?: string })?.errMsg ?? '';
        if (msg.includes('cancel')) {
          resolve(null);
          return;
        }
        reject(new Error(msg || '选图翻车了'));
      },
    });
  });
}

async function handlePickImage(): Promise<void> {
  if (imgBusy.value) return;
  try {
    const src = await pickImage();
    if (!src) return;
    imgBusy.value = true;
    imgStatus.value = '压图中，省点流量…';
    // 换图即作废上一张的识别结果，杜绝旧 readText 误入库
    imgReply.value = '';
    imgReadText.value = '';
    imgItems.value = [];
    const compressed = await compressImage(src, 80).catch(() => src);
    imgPath.value = compressed;
    imgStatus.value = '';
  } catch (err) {
    imgStatus.value = '';
    fail(err);
  } finally {
    imgBusy.value = false;
  }
}

/** 上传到 /api/ai/parse-image-upload，识别结果就地转成笔记草稿 */
async function handleParseImage(): Promise<void> {
  if (!imgPath.value) {
    say('先交一张图，军师才能开眼 👀');
    return;
  }
  imgBusy.value = true;
  imgStatus.value = '军师开眼读图中…';
  try {
    const result = await getAdapter().upload('/api/ai/parse-image-upload', imgPath.value, 'image');
    assertUpload(result, '识图失败');
    const parsed = result.data as AiParseResult;
    imgReply.value = typeof parsed.reply === 'string' ? parsed.reply : '';
    imgReadText.value = typeof parsed.readText === 'string' ? parsed.readText.trim() : '';
    imgItems.value = Array.isArray(parsed.items) ? parsed.items : [];
    imgStatus.value = '';
    imgPath.value = '';
    if (!imgReadText.value && imgItems.value.length === 0) {
      say('军师看图没读出干货，换张再试 🖼️');
    }
  } catch (err) {
    imgStatus.value = '';
    fail(err);
  } finally {
    imgBusy.value = false;
  }
}

/** 图上文字入库：超长按知识库上限裁剪，截断时提示注明 */
async function handleSaveReadText(): Promise<void> {
  const raw = imgReadText.value;
  if (!raw || kbSavingText.value) return;
  const truncated = raw.length > CONTENT_MAX;
  kbSavingText.value = true;
  try {
    await create({ source: 'image', content: safeSlice(raw, CONTENT_MAX) });
    uni.vibrateShort({ type: 'light', fail: () => {} });
    say(
      truncated
        ? `图上文字已入库（超长截了前 ${CONTENT_MAX} 字），军师又攒一笔 📚`
        : '图上文字已入库，军师又攒一笔 📚',
    );
    imgReadText.value = '';
  } catch (err) {
    fail(err);
  } finally {
    kbSavingText.value = false;
  }
}

/** AI 拆解条目也存成笔记：标题当 title，描述并进 content */
const kbSavingItems = ref(false);

async function handleSaveItems(): Promise<void> {
  if (imgItems.value.length === 0 || kbSavingItems.value) return;
  kbSavingItems.value = true;
  try {
    const result = await createBatch(
      imgItems.value.map((it) => ({
        title: safeSlice(it.title, TITLE_MAX),
        content: safeSlice(it.description ? `${it.title}\n${it.description}` : it.title, CONTENT_MAX),
        source: 'image' as const,
      })),
    );
    uni.vibrateShort({ type: 'light', fail: () => {} });
    say(`拆解结果已入库：${result.items.length} 条 📚`);
    imgItems.value = [];
    imgReply.value = '';
  } catch (err) {
    fail(err);
  } finally {
    kbSavingItems.value = false;
  }
}

/* ---------------- 条目列表 ---------------- */

const expanded = ref<Record<string, boolean>>({});

function toggleExpand(id: string): void {
  expanded.value = { ...expanded.value, [id]: !expanded.value[id] };
}

function snippetOf(item: KbItem): string {
  if (expanded.value[item.id]) return item.content;
  return item.content.length > SNIPPET_MAX ? `${safeSlice(item.content, SNIPPET_MAX)}…` : item.content;
}

/** 北京时间展示：后端存 ISO，本地格式化成 MM-DD HH:mm */
function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function handleRemove(id: string): Promise<void> {
  const ok = await new Promise<boolean>((resolve) => {
    uni.showModal({
      title: '确认清库',
      content: '确定把这条知识清出库房？',
      confirmText: '清走',
      cancelText: '留着',
      success: (r) => resolve(r.confirm),
      fail: () => resolve(false),
    });
  });
  if (!ok) return;
  try {
    await remove(id);
    say('这条知识已清出库 🧹');
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      say('这条已不在库里，刷新看看 🔄');
      void fetch().catch((e: unknown) => fail(e));
      return;
    }
    fail(err);
  }
}

/* ---------------- 生命周期 ---------------- */

async function bootstrap(): Promise<void> {
  if (!user.value) {
    await checkSession().catch(() => {});
  }
  if (!user.value) return;
  try {
    await fetch(searchQuery.value.trim() || undefined);
  } catch (err) {
    fail(err);
  }
}

// tabBar 页每次切回都刷新：从 apikey 分包配完钥匙回来能立刻看到效果
onShow(() => {
  void bootstrap();
});
</script>

<template>
  <view class="kb-page">
    <MemeToast v-if="toastMessage" :key="toastKey" :message="toastMessage" @close="toastMessage = ''" />
    <!-- Spec 5.2：选文件、选图入库都要碰隐私接口，进页面先过一道授权 -->
    <PrivacyDialog scene="知识库" />

    <!-- 未登录 -->
    <view v-if="!user" class="kb-gate card">
      <text class="kb-gate-emoji">🔒</text>
      <text class="kb-gate-title">库房只对打卡的牛马开放</text>
      <text class="kb-gate-sub">先回首页登录，军师才认得你是谁</text>
      <view class="btn btn--yellow kb-gate-btn" @tap="goLogin()">
        <text>去打卡 🕐</text>
      </view>
    </view>

    <scroll-view v-else scroll-y class="kb-scroll">
      <view class="kb-content">
        <!-- 招牌 -->
        <view class="kb-hero">
          <view class="kb-count-sticker">
            <text>存货 {{ items.length }}</text>
          </view>
          <text class="kb-hero-title">知识库</text>
          <text class="kb-hero-sub">军师的小本本 · 记下的都会翻出来用 📚</text>
        </view>

        <!-- 语义搜索 -->
        <view class="card kb-search-card">
          <view class="kb-search-row">
            <input
              v-model="searchQuery"
              class="input kb-search-input"
              type="text"
              confirm-type="search"
              placeholder="问问军师：库里有没有…"
              :disabled="searching"
              @confirm="handleSearch()"
            />
            <view class="btn btn--mini btn--blue" @tap="handleSearch()">
              <text>{{ searching ? '翻找中…' : '检索 🔍' }}</text>
            </view>
            <view v-if="searchQuery || searchActive" class="btn btn--mini" @tap="handleClearSearch()">
              <text>清空</text>
            </view>
          </view>
          <text v-if="searchActive" class="kb-search-hint">
            🎯 语义检索中（共 {{ items.length }} 条命中），清空看全部
          </text>
        </view>

        <!-- 三条入库通道 -->
        <view class="kb-tabs">
          <view class="kb-tab kb-tab--note" :class="{ active: tab === 'note' }" @tap="tab = 'note'">
            <text>记一笔 ✍️</text>
          </view>
          <view class="kb-tab kb-tab--file" :class="{ active: tab === 'file' }" @tap="tab = 'file'">
            <text>搬文件 📄</text>
          </view>
          <view class="kb-tab kb-tab--image" :class="{ active: tab === 'image' }" @tap="tab = 'image'">
            <text>识图 🖼️</text>
          </view>
        </view>

        <!-- 通道一：手写笔记 -->
        <view v-if="tab === 'note'" class="card kb-panel">
          <text class="section-title">记一笔 📝</text>
          <view class="field">
            <view class="kb-label-row">
              <text class="kb-label">标题（可选）</text>
              <text class="kb-count" :class="{ over: formTitle.length > TITLE_MAX }">
                {{ formTitle.length }}/{{ TITLE_MAX }}
              </text>
            </view>
            <input
              v-model="formTitle"
              class="input"
              type="text"
              :maxlength="TITLE_MAX"
              placeholder="给这条知识起个名，不起也行"
              :disabled="saving"
            />
            <text v-if="formTitleError" class="field-error">⚠️ {{ formTitleError }}</text>
          </view>
          <view class="field">
            <view class="kb-label-row">
              <text class="kb-label">内容（必填）</text>
              <text class="kb-count" :class="{ over: formContent.length > CONTENT_MAX }">
                {{ formContent.length }}/{{ CONTENT_MAX }}
              </text>
            </view>
            <textarea
              v-model="formContent"
              class="input kb-textarea"
              :maxlength="CONTENT_MAX"
              placeholder="经验、结论、备忘…军师拆解时会随手翻这里"
              :disabled="saving"
            />
            <text v-if="formContentError" class="field-error">⚠️ {{ formContentError }}</text>
          </view>
          <view class="btn btn--yellow kb-full" @tap="handleAddNote()">
            <text>{{ saving ? '军师入库中…' : '存进知识库 📥' }}</text>
          </view>
        </view>

        <!-- 通道二：文件入库 -->
        <view v-else-if="tab === 'file'" class="card kb-panel">
          <text class="section-title">搬个文件 📄</text>
          <view class="kb-pick" :class="{ busy: fileBusy }" @tap="handlePickFile()">
            <text v-if="pickedFile" class="kb-pick-name">📎 {{ pickedFile.name }}</text>
            <text v-else class="kb-pick-text">点这里从聊天里选文件（PDF / DOCX / TXT / MD）</text>
          </view>
          <text class="kb-hint">
            PDF、DOCX 交后端代解（云端抠字）；TXT / MD 也可以就地切块，原文不上传。
          </text>
          <text v-if="fileStatus" class="kb-status">{{ fileStatus }}</text>
          <view class="kb-btn-row">
            <view
              class="btn btn--blue kb-flex1"
              :class="{ 'kb-disabled': !pickedFile || fileBusy }"
              @tap="handleUploadFile()"
            >
              <text>{{ fileBusy ? '搬运中…' : '交给后端代解 📮' }}</text>
            </view>
            <view
              class="btn btn--green kb-flex1"
              :class="{ 'kb-disabled': !pickedFile || fileBusy }"
              @tap="handleLocalExtract()"
            >
              <text>就地切块入库 ✂️</text>
            </view>
          </view>
        </view>

        <!-- 通道三：图片入库 -->
        <view v-else class="card kb-panel">
          <text class="section-title">有图有真相 🖼️</text>
          <view class="kb-pick" :class="{ busy: imgBusy }" @tap="handlePickImage()">
            <image v-if="imgPath" class="kb-thumb" :src="imgPath" mode="aspectFit" />
            <text v-else class="kb-pick-text">点这里交图（相册 / 拍照，JPEG、PNG）</text>
          </view>
          <text v-if="imgStatus" class="kb-status">{{ imgStatus }}</text>
          <view class="btn btn--blue kb-full" :class="{ 'kb-disabled': !imgPath || imgBusy }" @tap="handleParseImage()">
            <text>{{ imgBusy ? '军师开眼中…' : '军师识图 🔍' }}</text>
          </view>

          <!-- 识别结果（AI 生成，须显式标注） -->
          <view v-if="imgReply || imgReadText || imgItems.length" class="kb-ai-box">
            <view class="kb-ai-head">
              <text class="kb-ai-title">军师读图结果</text>
              <text class="ai-badge">AI 生成 · 请确认后采纳</text>
            </view>
            <text v-if="imgReply" class="kb-ai-reply">💬 {{ imgReply }}</text>

            <view v-if="imgReadText" class="kb-ai-block">
              <text class="kb-ai-label">图上文字（{{ imgReadText.length }} 字）</text>
              <text class="kb-ai-text" user-select>{{ safeSlice(imgReadText, 400) }}{{ imgReadText.length > 400 ? '…' : '' }}</text>
              <view class="btn btn--mini btn--green" @tap="handleSaveReadText()">
                <text>{{ kbSavingText ? '誊抄入库中…' : '存入知识库 📚' }}</text>
              </view>
            </view>

            <view v-if="imgItems.length" class="kb-ai-block">
              <text class="kb-ai-label">拆出的活（{{ imgItems.length }}）</text>
              <view v-for="(it, idx) in imgItems" :key="idx" class="kb-ai-item">
                <text class="kb-ai-item-title">{{ idx + 1 }}. {{ it.title }}</text>
                <text v-if="it.description" class="kb-ai-item-desc">{{ it.description }}</text>
              </view>
              <view class="btn btn--mini btn--yellow" @tap="handleSaveItems()">
                <text>{{ kbSavingItems ? '入库中…' : '拆解结果也存进库 📥' }}</text>
              </view>
            </view>
          </view>
        </view>

        <view class="dashed-sep"></view>

        <!-- 条目列表 -->
        <view class="kb-list-head">
          <text class="section-title">库里的存货（{{ items.length }}）</text>
        </view>

        <view v-if="error" class="error-card">
          <text>💥 {{ error }}</text>
        </view>

        <view v-if="loading" class="kb-empty">
          <text>牛马正在狂奔加载… 🏃💨</text>
        </view>
        <view v-else-if="items.length === 0" class="kb-empty kb-empty--dashed">
          <text class="kb-empty-emoji">🗄️</text>
          <text>{{ searchActive ? '这问题军师答不上来，换个问法？' : '知识库空空如也，先搬点砖进来 🧱' }}</text>
        </view>

        <view v-else class="kb-list">
          <view
            v-for="(item, idx) in items"
            :key="item.id"
            class="kb-card"
            :style="{ animationDelay: (idx % 8) * 40 + 'ms' }"
          >
            <view class="kb-hole kb-hole--top"></view>
            <view class="kb-hole kb-hole--bottom"></view>
            <view class="kb-card-head">
              <text class="kb-src" :class="badgeOf(item).cls">{{ badgeOf(item).label }}</text>
              <text class="kb-time">{{ formatTime(item.createdAt) }}</text>
              <view class="icon-btn kb-del" @tap="handleRemove(item.id)">
                <text>🗑️</text>
              </view>
            </view>
            <text v-if="item.title" class="kb-card-title">{{ item.title }}</text>
            <text class="kb-card-content" user-select>{{ snippetOf(item) }}</text>
            <view v-if="item.content.length > SNIPPET_MAX" class="kb-more" @tap="toggleExpand(item.id)">
              <text>{{ expanded[item.id] ? '收起 ▲' : '展开全文 ▼' }}</text>
            </view>
            <text v-if="item.sourceRef" class="kb-card-ref">🔗 {{ item.sourceRef }}</text>
          </view>
        </view>

        <view class="kb-footer">
          <text class="kb-footer-text">知识库 · 攒下的经验都是将来的底气 🧱</text>
        </view>
      </view>
    </scroll-view>
  </view>
</template>

<style scoped>
.kb-page {
  min-height: 100vh;
  background: var(--paper);
  background-image: repeating-linear-gradient(
    135deg,
    rgba(0, 0, 0, 0.035) 0 10rpx,
    rgba(0, 0, 0, 0) 10rpx 44rpx
  );
}
.kb-scroll {
  height: 100vh;
}
.kb-content {
  padding: 28rpx 24rpx 140rpx;
}

/* 招牌 */
.kb-hero {
  position: relative;
  padding: 8rpx 0 28rpx;
}
.kb-hero-title {
  display: block;
  font-family: var(--font-display);
  font-size: 64rpx;
  font-weight: 900;
  letter-spacing: 8rpx;
  color: var(--blue);
  text-shadow: 6rpx 6rpx 0 var(--ink);
}
.kb-hero-sub {
  display: block;
  margin-top: 16rpx;
  font-size: 24rpx;
  font-weight: 700;
  opacity: 0.78;
}
.kb-count-sticker {
  position: absolute;
  right: 8rpx;
  top: 4rpx;
  padding: 8rpx 20rpx;
  background: var(--yellow);
  border: 4rpx solid var(--ink);
  border-radius: 40rpx;
  box-shadow: 4rpx 4rpx 0 var(--ink);
  transform: rotate(6deg);
  font-size: 22rpx;
  font-weight: 900;
  letter-spacing: 1rpx;
}

/* 搜索 */
.kb-search-card {
  padding: 24rpx;
}
.kb-search-row {
  display: flex;
  align-items: center;
  gap: 12rpx;
}
.kb-search-input {
  flex: 1;
  min-width: 0;
}
.kb-search-hint {
  display: block;
  margin-top: 14rpx;
  font-size: 22rpx;
  font-weight: 700;
  color: var(--blue);
}

/* 抽屉拉手 tab */
.kb-tabs {
  display: flex;
  gap: 12rpx;
  margin: 4rpx 0 24rpx;
}
.kb-tab {
  flex: 1;
  padding: 18rpx 6rpx;
  text-align: center;
  font-size: 26rpx;
  font-weight: 900;
  letter-spacing: 1rpx;
  background: #fff;
  border: 4rpx solid var(--ink);
  border-radius: 16rpx 16rpx 6rpx 6rpx;
  box-shadow: 6rpx 6rpx 0 var(--ink);
  transition: transform 0.12s ease, box-shadow 0.12s ease;
}
.kb-tab.active {
  transform: translate(4rpx, 4rpx);
  box-shadow: 0 0 0 var(--ink);
}
.kb-tab--note.active {
  background: var(--yellow);
}
.kb-tab--file.active {
  background: var(--pink);
  color: #fff;
}
.kb-tab--image.active {
  background: var(--blue);
  color: #fff;
}

/* 面板 */
.kb-panel {
  animation: fadeIn 0.24s ease-out both;
}
.kb-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8rpx;
}
.kb-label {
  font-size: 24rpx;
  font-weight: 900;
  opacity: 0.8;
}
.kb-count {
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.6;
}
.kb-count.over {
  color: var(--red);
  opacity: 1;
}
.kb-textarea {
  height: 280rpx;
  padding: 18rpx 20rpx 18rpx 26rpx;
  border-left: 12rpx solid var(--pink);
  line-height: 1.7;
}
.kb-full {
  width: 100%;
  padding: 22rpx 0;
  font-size: 30rpx;
  text-align: center;
}
.kb-btn-row {
  display: flex;
  gap: 16rpx;
  margin-top: 20rpx;
}
.kb-flex1 {
  flex: 1;
  padding: 20rpx 8rpx;
  font-size: 26rpx;
  text-align: center;
}
.kb-disabled {
  opacity: 0.45;
}

/* 选文件 / 选图区 */
.kb-pick {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 160rpx;
  padding: 24rpx;
  background: #fff;
  border: 4rpx dashed var(--ink);
  border-radius: 16rpx;
  text-align: center;
}
.kb-pick.busy {
  opacity: 0.6;
}
.kb-pick-text {
  font-size: 26rpx;
  font-weight: 900;
  opacity: 0.8;
}
.kb-pick-name {
  font-size: 26rpx;
  font-weight: 900;
  color: var(--blue);
  word-break: break-all;
}
.kb-thumb {
  width: 240rpx;
  height: 240rpx;
}
.kb-hint {
  display: block;
  margin-top: 14rpx;
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.68;
  line-height: 1.6;
}
.kb-status {
  display: block;
  margin-top: 14rpx;
  padding: 12rpx 18rpx;
  font-size: 24rpx;
  font-weight: 900;
  color: var(--ink);
  background: var(--yellow);
  border: 3rpx solid var(--ink);
  border-radius: 10rpx;
  animation: shake 2.4s ease-in-out infinite;
}

/* AI 生成结果盒 */
.kb-ai-box {
  margin-top: 24rpx;
  padding: 22rpx;
  background: #fff;
  border: 4rpx solid var(--ink);
  border-radius: 16rpx 6rpx 16rpx 6rpx;
  box-shadow: 6rpx 6rpx 0 var(--blue);
  animation: slideUp 0.26s ease-out both;
}
.kb-ai-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12rpx;
  flex-wrap: wrap;
}
.kb-ai-title {
  font-size: 28rpx;
  font-weight: 900;
}
.ai-badge {
  padding: 4rpx 14rpx;
  font-size: 20rpx;
  font-weight: 900;
  letter-spacing: 1rpx;
  color: var(--yellow);
  background: var(--ink);
  border-radius: 20rpx;
}
.kb-ai-reply {
  display: block;
  margin-top: 14rpx;
  font-size: 26rpx;
  font-weight: 700;
  line-height: 1.65;
}
.kb-ai-block {
  margin-top: 18rpx;
  padding-top: 18rpx;
  border-top: 3rpx dashed var(--ink);
}
.kb-ai-label {
  display: block;
  font-size: 22rpx;
  font-weight: 900;
  opacity: 0.7;
  margin-bottom: 10rpx;
}
.kb-ai-text {
  display: block;
  padding: 16rpx;
  font-size: 24rpx;
  line-height: 1.7;
  background: var(--paper);
  border: 3rpx solid var(--ink);
  border-radius: 10rpx;
  margin-bottom: 14rpx;
}
.kb-ai-item {
  padding: 10rpx 0;
  border-bottom: 2rpx dashed rgba(0, 0, 0, 0.18);
}
.kb-ai-item-title {
  display: block;
  font-size: 26rpx;
  font-weight: 900;
}
.kb-ai-item-desc {
  display: block;
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.72;
  margin-top: 4rpx;
}

/* 列表 */
.kb-list-head {
  margin-bottom: 16rpx;
}
.kb-empty {
  padding: 48rpx 24rpx;
  text-align: center;
  font-size: 26rpx;
  font-weight: 900;
  opacity: 0.7;
}
.kb-empty--dashed {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14rpx;
  border: 4rpx dashed var(--ink);
  border-radius: 18rpx;
  opacity: 0.75;
}
.kb-empty-emoji {
  font-size: 64rpx;
}
.kb-card {
  position: relative;
  padding: 22rpx 22rpx 22rpx 52rpx;
  margin-bottom: 26rpx;
  background: var(--card-bg);
  border: 4rpx solid var(--ink);
  border-radius: 18rpx 6rpx 18rpx 6rpx;
  box-shadow: 6rpx 6rpx 0 var(--ink);
  animation: fadeIn 0.3s ease-out both;
}
.kb-hole {
  position: absolute;
  left: 18rpx;
  width: 16rpx;
  height: 16rpx;
  border-radius: 50%;
  background: var(--paper);
  border: 3rpx solid var(--ink);
}
.kb-hole--top {
  top: 40rpx;
}
.kb-hole--bottom {
  bottom: 40rpx;
}
.kb-card-head {
  display: flex;
  align-items: center;
  gap: 12rpx;
  margin-bottom: 12rpx;
}
.kb-src {
  padding: 4rpx 14rpx;
  font-size: 20rpx;
  font-weight: 900;
  border: 3rpx solid var(--ink);
  border-radius: 30rpx;
  background: #fff;
  transform: rotate(-2deg);
}
.kb-src--note {
  background: var(--yellow);
}
.kb-src--pdf {
  background: var(--pink);
  color: #fff;
}
.kb-src--task {
  background: var(--green);
}
.kb-src--image {
  background: var(--blue);
  color: #fff;
}
.kb-src--txt,
.kb-src--md,
.kb-src--html,
.kb-src--docx,
.kb-src--code {
  background: #fff;
}
.kb-time {
  flex: 1;
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.6;
}
.kb-del {
  width: 52rpx;
  height: 52rpx;
}
.kb-card-title {
  display: block;
  font-size: 30rpx;
  font-weight: 900;
  letter-spacing: 1rpx;
  margin-bottom: 8rpx;
}
.kb-card-content {
  display: block;
  font-size: 26rpx;
  line-height: 1.7;
  opacity: 0.9;
  word-break: break-all;
}
.kb-more {
  margin-top: 10rpx;
  font-size: 22rpx;
  font-weight: 900;
  color: var(--blue);
}
.kb-card-ref {
  display: block;
  margin-top: 10rpx;
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.62;
  word-break: break-all;
}

/* 登录闸门 */
.kb-gate {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16rpx;
  margin: 120rpx 32rpx;
  padding: 56rpx 40rpx;
  text-align: center;
}
.kb-gate-emoji {
  font-size: 88rpx;
}
.kb-gate-title {
  font-size: 34rpx;
  font-weight: 900;
}
.kb-gate-sub {
  font-size: 24rpx;
  font-weight: 700;
  opacity: 0.7;
}
.kb-gate-btn {
  margin-top: 12rpx;
  padding: 20rpx 44rpx;
}

.kb-footer {
  padding: 40rpx 0 20rpx;
  text-align: center;
}
.kb-footer-text {
  font-size: 22rpx;
  font-weight: 700;
  opacity: 0.6;
}
</style>
