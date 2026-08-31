<script setup lang="ts">
import type { CompletedFilter, Tag } from '@todo/shared';

import { tagColorOf } from '@/utils/tagColor';

defineProps<{
	value: CompletedFilter;
	activeTag?: Tag;
}>();

const emit = defineEmits<{
	(e: 'change', value: CompletedFilter): void;
	(e: 'clearTag'): void;
}>();

const options: { key: CompletedFilter; label: string }[] = [
	{ key: 'all', label: '全部 📋' },
	{ key: 'active', label: '未完成 🏃' },
	{ key: 'done', label: '已完成 🎉' },
];
</script>

<template>
	<div>
		<h2 class="section-title">筛选面板 🎛️</h2>

		<div class="filter-seg" role="group" aria-label="完成状态筛选">
			<button
				v-for="opt in options"
				:key="opt.key"
				class="btn btn--mini"
				:class="{ active: value === opt.key }"
				type="button"
				@click="emit('change', opt.key)"
			>
				{{ opt.label }}
			</button>
		</div>

		<hr class="dashed-sep" />

		<div v-if="activeTag" class="filter-tag-line">
			正在筛：
			<span class="chip active">
				<span class="dot" :style="{ background: tagColorOf(activeTag) }"></span>
				{{ activeTag.name }}
				<button class="chip-x" type="button" title="清除标签筛选" @click="emit('clearTag')">
					✕
				</button>
			</span>
		</div>
		<p v-else class="filter-tag-line muted">没筛标签，全部牛马都在岗</p>
	</div>
</template>
