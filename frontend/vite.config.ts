import { fileURLToPath, URL } from 'node:url';

import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [vue()],
	resolve: {
		alias: {
			'@': fileURLToPath(new URL('./src', import.meta.url)),
			'@todo/shared': fileURLToPath(new URL('../shared/src/index.ts', import.meta.url)),
		},
	},
	server: {
		proxy: {
			// 与后端实际端口保持一致：BACKEND_PORT 优先，其次 PORT，默认 3301
			'/api': `http://localhost:${process.env.BACKEND_PORT ?? process.env.PORT ?? 3301}`,
			'/privacy': `http://localhost:${process.env.BACKEND_PORT ?? process.env.PORT ?? 3301}`,
		},
	},
});
