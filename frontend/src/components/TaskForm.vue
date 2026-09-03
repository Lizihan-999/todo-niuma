<script setup lang="ts">
import { ref } from 'vue';

import type { Priority, Recurrence, Tag, Task, TaskCreateInput } from '@todo/shared';

import { tagColorOf } from '@/utils/tagColor';

const props = defineProps<{
	/** 编辑模式：传入待编辑任务；不传为新建 */
	initial?: Task;
	tags: Tag[];
	submitText?: string;
}>();

const emit = defineEmits<{
	(e: 'submit', payload: TaskCreateInput): void;
	(e: 'cancel'): void;
}>();

const title = ref(props.initial?.title ?? '');
const description = ref(props.initial?.description ?? '');
const priority = ref<Priority>(props.initial?.priority ?? 'medium');
const dueDate = ref(props.initial?.dueDate ?? '');
const tagIds = ref<string[]>(props.initial?.tagIds ?? []);
const recurrence = ref<Recurrence>(props.initial?.recurrence ?? 'once');
const titleError = ref('');

const priorities: { value: Priority; label: string }[] = [
	{ value: 'high', label: '火烧眉毛 🔥' },
	{ value: 'medium', label: '正常搬砖 🧱' },
	{ value: 'low', label: '不急，先摸鱼 🐟' },
];

function toggleTag(id: string): void {
	tagIds.value = tagIds.value.includes(id)
		? tagIds.value.filter((t) => t !== id)
		: [...tagIds.value, id];
}

function handleSubmit(): void {
	const trimmed = title.value.trim();
	if (!trimmed) {
		titleError.value = '标题都不写，牛马无从下手啊！';
		return;
	}
	titleError.value = '';
	emit('submit', {
		title: trimmed,
		description: description.value.trim() || undefined,
		priority: priority.value,
		dueDate: dueDate.value || undefined,
		tagIds: tagIds.value,
		recurrence: recurrence.value,
	});
	// 新建模式下清空表单，继续领下一个活
	if (!props.initial) {
		title.value = '';
		description.value = '';
		priority.value = 'medium';
		dueDate.value = '';
		tagIds.value = [];
		recurrence.value = 'once';
	}
}
</script>

<template>
	<form class="form-grid" @submit.prevent="handleSubmit">
		<div class="form-head">
			<h2 class="section-title">{{ initial ? '改活现场 🔧' : '领一个新活 📦' }}</h2>
			<button v-if="initial" class="btn btn--mini" type="button" @click="emit('cancel')">
				不改了
			</button>
		</div>

		<div class="field">
			<label for="task-title">标题（必填）</label>
			<input
				id="task-title"
				v-model="title"
				class="input"
				type="text"
				placeholder="这活叫什么？"
				@input="titleError = ''"
			/>
			<p v-if="titleError" class="field-error">⚠️ {{ titleError }}</p>
		</div>

		<div class="field">
			<label for="task-desc">描述</label>
			<textarea
				id="task-desc"
				v-model="description"
				class="input"
				rows="3"
				placeholder="细节写一写，干起来不懵"
			></textarea>
		</div>

		<div class="form-row">
			<div class="field">
				<label>优先级</label>
				<div class="seg" role="group" aria-label="优先级">
					<button
						v-for="p in priorities"
						:key="p.value"
						class="btn btn--mini"
						:class="{ active: priority === p.value }"
						type="button"
						@click="priority = p.value"
					>
						{{ p.label }}
					</button>
				</div>
			</div>
			<div class="field">
				<label for="task-due">截止日期</label>
				<input id="task-due" v-model="dueDate" class="input" type="date" />
			</div>
		</div>

		<div class="field">
			<label>重复</label>
			<div class="seg" role="group" aria-label="重复类型">
				<button
					class="btn btn--mini"
					:class="{ active: recurrence === 'once' }"
					type="button"
					:disabled="!!initial"
					@click="recurrence = 'once'"
				>
					一次性
				</button>
				<button
					class="btn btn--mini"
					:class="{ active: recurrence === 'daily' }"
					type="button"
					:disabled="!!initial"
					@click="recurrence = 'daily'"
				>
					每日
				</button>
			</div>
			<p v-if="initial" class="muted" style="margin:4px 0 0;font-size:12px;opacity:0.7">创建后不可更改</p>
		</div>

		<div class="field">
			<label>标签</label>
			<p v-if="tags.length === 0" class="muted">还没有标签，先去左边车间造一个</p>
			<div v-else class="seg">
				<label
					v-for="tag in tags"
					:key="tag.id"
					class="chip"
					:class="{ active: tagIds.includes(tag.id) }"
				>
					<input
						type="checkbox"
						:checked="tagIds.includes(tag.id)"
						@change="toggleTag(tag.id)"
					/>
					<span class="dot" :style="{ background: tagColorOf(tag) }"></span>
					{{ tag.name }}
				</label>
			</div>
		</div>

		<div>
			<button class="btn btn--yellow" type="submit">
				{{ submitText ?? '上架新活 📦' }}
			</button>
		</div>
	</form>
</template>
