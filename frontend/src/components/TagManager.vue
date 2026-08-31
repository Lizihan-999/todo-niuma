<script setup lang="ts">
import { ref } from 'vue';

import type { Tag } from '@todo/shared';

import { tagColorOf } from '@/utils/tagColor';

defineProps<{
	tags: Tag[];
	activeTagId?: string;
}>();

const emit = defineEmits<{
	(e: 'select', id: string | undefined): void;
	(e: 'create', name: string): void;
	(e: 'rename', id: string, name: string): void;
	(e: 'remove', id: string): void;
}>();

const newName = ref('');
const editingId = ref<string | null>(null);
const draft = ref('');

function submitCreate(): void {
	const name = newName.value.trim();
	if (!name) return;
	emit('create', name);
	newName.value = '';
}

function startRename(tag: Tag): void {
	editingId.value = tag.id;
	draft.value = tag.name;
}

function commitRename(id: string): void {
	if (editingId.value !== id) return;
	const name = draft.value.trim();
	editingId.value = null;
	if (name) emit('rename', id, name);
}

function cancelRename(): void {
	editingId.value = null;
}

function removeTag(tag: Tag): void {
	if (window.confirm(`确定把标签「${tag.name}」撕掉？`)) {
		emit('remove', tag.id);
	}
}
</script>

<template>
	<div>
		<h2 class="section-title">标签车间 🏷️</h2>

		<button
			class="chip"
			:class="{ active: !activeTagId }"
			type="button"
			@click="emit('select', undefined)"
		>
			全部任务
		</button>

		<ul v-if="tags.length > 0" class="tag-list">
			<li
				v-for="tag in tags"
				:key="tag.id"
				class="tag-row"
				:class="{ active: tag.id === activeTagId }"
			>
				<template v-if="editingId === tag.id">
					<input
						v-model="draft"
						class="input tag-edit-input"
						type="text"
						aria-label="编辑标签名"
						@keyup.enter="commitRename(tag.id)"
						@keyup.esc="cancelRename"
						@blur="commitRename(tag.id)"
					/>
				</template>
				<template v-else>
					<button class="tag-name-btn" type="button" @click="emit('select', tag.id)">
						<span class="dot" :style="{ background: tagColorOf(tag) }"></span>
						{{ tag.name }}
					</button>
					<button class="icon-btn" type="button" title="改名" @click="startRename(tag)">
						✏️
					</button>
					<button class="icon-btn" type="button" title="撕掉" @click="removeTag(tag)">
						🗑️
					</button>
				</template>
			</li>
		</ul>
		<p v-else class="tag-empty muted">还没有标签，下面造一个 👇</p>

		<div class="tag-add">
			<input
				v-model="newName"
				class="input"
				type="text"
				placeholder="新标签名…"
				aria-label="新标签名"
				@keyup.enter="submitCreate"
			/>
			<button class="btn btn--blue" type="button" @click="submitCreate">贴！</button>
		</div>
	</div>
</template>
