import { computed, ref } from 'vue';

import type { AiDraftTask, Priority, TaskCreateInput } from '@todo/shared';

import { taskApi } from '@/api/client';

/**
 * 军师草稿列表态（模块级单例，与 useAuth 同款）：
 * 拆解/识图产出的草稿在这里勾选、编辑、移除，确认后批量入库。
 * 面板反复开合时草稿不丢。
 */

/** 本地草稿：在 AiDraftTask 之上加选中态与本地序号 */
export interface AiDraft extends AiDraftTask {
	/** 本地自增键，无外部含义，仅作 v-for key 与定位 */
	key: number;
	checked: boolean;
}

const drafts = ref<AiDraft[]>([]);
const submitting = ref(false);
const reply = ref('');
const dropped = ref(0);
let nextKey = 1;

/**
 * 代际号（修复(p3) 在途请求跨账号残留）：
 * clear()（账号切换/登出清零）会使代际 +1；拆解/识图请求在 await 前取 stamp()，
 * 返回后 isCurrent(gen) 仍成立才允许写回单例，否则丢弃结果，
 * 防止切换前已在途的慢请求（20~25s）把上一账号草稿写回给下一账号。
 */
let generation = 0;

/** 'YYYY-MM-DD' 粗校验：后端同款格式，不合法的日期不随批次提交 */
const DUE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function useAiDrafts() {
	/** 新一轮拆解结果替换旧草稿（默认全部勾选） */
	function load(items: AiDraftTask[], newReply: string, newDropped: number): void {
		drafts.value = items.map((item) => ({
			key: nextKey++,
			title: item.title,
			description: item.description,
			priority: item.priority,
			dueDate: item.dueDate,
			checked: true,
		}));
		reply.value = newReply;
		dropped.value = newDropped;
	}

	function find(key: number): AiDraft | undefined {
		return drafts.value.find((d) => d.key === key);
	}

	function setTitle(key: number, title: string): void {
		const draft = find(key);
		if (draft) draft.title = title;
	}

	function setPriority(key: number, priority: Priority): void {
		const draft = find(key);
		if (draft) draft.priority = priority;
	}

	function setDueDate(key: number, dueDate: string): void {
		const draft = find(key);
		if (draft) draft.dueDate = dueDate || undefined;
	}

	function toggleChecked(key: number): void {
		const draft = find(key);
		if (draft) draft.checked = !draft.checked;
	}

	function remove(key: number): void {
		drafts.value = drafts.value.filter((d) => d.key !== key);
	}

	/** 清空（上架成功后 / 换一轮拆解前 / 账号切换）；同时推进代际使在途请求结果作废 */
	function clear(): void {
		generation += 1;
		drafts.value = [];
		reply.value = '';
		dropped.value = 0;
	}

	/** 取当前代际号（在 await 前调用） */
	function stamp(): number {
		return generation;
	}

	/** 代际是否仍是当前（在 await 返回后调用）；false 表示期间发生过 clear，应丢弃结果 */
	function isCurrent(gen: number): boolean {
		return gen === generation;
	}

	/** 合法 = 勾选 且 标题非空 且（若有）截止日期格式正确 */
	const submittable = computed(() =>
		drafts.value.filter(
			(d) =>
				d.checked &&
				d.title.trim() !== '' &&
				(d.dueDate === undefined || DUE_DATE_RE.test(d.dueDate)),
		),
	);

	/**
	 * 提交勾选且合法的草稿：成功返回入库条数并清空列表。
	 * 401 等错误原样上抛，由调用方用 isUnauthorizedError 决定回登录态。
	 */
	async function submitChecked(): Promise<number> {
		const batch = submittable.value;
		if (batch.length === 0) return 0;
		submitting.value = true;
		try {
			const tasks: TaskCreateInput[] = batch.map((d) => ({
				title: d.title.trim(),
				description: d.description,
				priority: d.priority,
				dueDate: d.dueDate,
			}));
			await taskApi.batch(tasks);
			clear();
			return tasks.length;
		} finally {
			submitting.value = false;
		}
	}

	return {
		drafts,
		reply,
		dropped,
		submitting,
		submittable,
		load,
		setTitle,
		setPriority,
		setDueDate,
		toggleChecked,
		remove,
		clear,
		stamp,
		isCurrent,
		submitChecked,
	};
}
