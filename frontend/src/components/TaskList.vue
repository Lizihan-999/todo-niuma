<script setup lang="ts">
import type { SortOrder, Tag, Task, TaskSortKey } from '@todo/shared';

import TaskItem from './TaskItem.vue';

defineProps<{
	tasks: Task[];
	tags: Tag[];
	loading: boolean;
	sortBy: TaskSortKey;
	order: SortOrder;
}>();

const emit = defineEmits<{
	(e: 'sort', key: TaskSortKey): void;
	(e: 'toggleOrder'): void;
	(e: 'toggle', task: Task): void;
	(e: 'edit', task: Task): void;
	(e: 'remove', task: Task): void;
	(e: 'sink', task: Task): void;
}>();

const sortOptions: { key: TaskSortKey; label: string }[] = [
	{ key: 'priority', label: '优先级' },
	{ key: 'dueDate', label: '截止日期' },
	{ key: 'createdAt', label: '创建时间' },
];
</script>

<template>
	<section class="card list-card">
		<div class="list-toolbar">
			<h2 class="section-title">牛马任务清单 📋</h2>
			<div class="sort-group" role="group" aria-label="排序方式">
				<button
					v-for="opt in sortOptions"
					:key="opt.key"
					class="btn btn--mini"
					:class="{ active: sortBy === opt.key }"
					type="button"
					@click="emit('sort', opt.key)"
				>
					{{ opt.label }}
				</button>
				<button class="btn btn--mini" type="button" title="切换升降序" @click="emit('toggleOrder')">
					{{ order === 'asc' ? '升序 ⬆' : '降序 ⬇' }}
				</button>
			</div>
		</div>

		<hr class="dashed-sep" />

		<p v-if="loading" class="list-loading">牛马正在狂奔加载… 🏃💨</p>
		<p v-else-if="tasks.length === 0" class="list-empty">当前没有牛马任务，摸鱼合法化 🐟</p>
		<ul v-else class="task-list">
			<TaskItem
				v-for="task in tasks"
				:key="task.id"
				:task="task"
				:tags="tags"
				@toggle="(t) => emit('toggle', t)"
				@edit="(t) => emit('edit', t)"
				@remove="(t) => emit('remove', t)"
				@sink="(t) => emit('sink', t)"
			/>
		</ul>
	</section>
</template>
