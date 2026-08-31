<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';

defineProps<{
	message: string;
}>();

const emit = defineEmits<{
	(e: 'close'): void;
}>();

const leaving = ref(false);
let hideTimer: ReturnType<typeof setTimeout> | undefined;
let closeTimer: ReturnType<typeof setTimeout> | undefined;

onMounted(() => {
	hideTimer = setTimeout(() => {
		leaving.value = true;
		closeTimer = setTimeout(() => emit('close'), 300);
	}, 2500);
});

onBeforeUnmount(() => {
	if (hideTimer) clearTimeout(hideTimer);
	if (closeTimer) clearTimeout(closeTimer);
});
</script>

<template>
	<div class="meme-toast" :class="{ leaving }" role="status" aria-live="polite">
		{{ message }}
	</div>
</template>
