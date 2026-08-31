<script setup lang="ts">
import { ref } from 'vue';

import { overdueQuotes, pickRandom } from '@/data/quotes';

defineProps<{
	count: number;
}>();

// 挂载时随机取一条逾期语录（横幅由 v-if 控制，每次出现都会重新取）
const quote = ref(pickRandom(overdueQuotes));
</script>

<template>
	<div class="overdue-banner" role="alert">
		<span class="banner-emoji" aria-hidden="true">🚨</span>
		<span>牛马警告：有 {{ count }} 个活逾期了 · {{ quote }}</span>
	</div>
</template>
