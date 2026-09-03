<script setup lang="ts">
import { computed } from 'vue';

import type { Tag, Task } from '@todo/shared';

import { isOverdueTask } from '@/composables/useTasks';
import { tagColorOf } from '@/utils/tagColor';

const props = defineProps<{
	task: Task;
	tags: Tag[];
}>();

const emit = defineEmits<{
	(e: 'toggle', task: Task): void;
	(e: 'edit', task: Task): void;
	(e: 'remove', task: Task): void;
	(e: 'sink', task: Task): void;
}>();

const overdue = computed(() => isOverdueTask(props.task));
const taskTags = computed(() => props.tags.filter((t) => props.task.tagIds.includes(t.id)));

const priorityMeta: Record<Task['priority'], { label: string; cls: string }> = {
	high: { label: '火烧眉毛 🔥', cls: 'p-high' },
	medium: { label: '正常搬砖 🧱', cls: 'p-medium' },
	low: { label: '不急，先摸鱼 🐟', cls: 'p-low' },
};
</script>

<template>
	<li class="task-item" :class="{ done: task.completed, overdue }">
		<button
			class="check-big"
			:class="{ checked: task.completed }"
			type="button"
			:aria-label="task.completed ? '标为未完成' : '标为完成'"
			:aria-pressed="task.completed"
			@click="emit('toggle', task)"
		>
			<span v-if="task.completed">✔</span>
		</button>

		<div class="task-body">
			<h3 class="task-title">{{ task.title }}</h3>
			<p v-if="task.description" class="task-desc">{{ task.description }}</p>
			<div class="task-meta">
				<span class="badge" :class="priorityMeta[task.priority].cls">
					{{ priorityMeta[task.priority].label }}
				</span>
				<span v-if="task.recurrence === 'daily'" class="badge badge-daily">🔁 每日</span>
				<span v-if="task.recurrence === 'daily' && task.streak" class="badge badge-daily">🔥 连续 {{ task.streak }} 天</span>
				<span v-if="task.dueDate" class="task-due" :class="{ overdue }">
					📅 {{ task.dueDate }}
					<template v-if="overdue">· 已逾期</template>
				</span>
				<span v-for="tag in taskTags" :key="tag.id" class="chip chip--sm">
					<span class="dot" :style="{ background: tagColorOf(tag) }"></span>
					{{ tag.name }}
				</span>
			</div>
		</div>

		<div class="task-actions">
			<!-- 三期：完成态专属——把这条活沉淀进知识库（火种按钮，仅完成瞬间可见） -->
			<button
				v-if="task.completed"
				class="icon-btn"
				type="button"
				title="沉淀到知识库"
				@click="emit('sink', task)"
			>
				📚
			</button>
			<button class="icon-btn" type="button" title="编辑" @click="emit('edit', task)">
				✏️
			</button>
			<button class="icon-btn" type="button" title="删除" @click="emit('remove', task)">
				🗑️
			</button>
		</div>
	</li>
</template>
