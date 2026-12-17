import { defineConfig } from 'vite';
import uni from '@dcloudio/vite-plugin-uni';
import { resolve } from 'path';

export default defineConfig({
  plugins: [uni()],
  resolve: {
    alias: {
      '@todo/shared': resolve(__dirname, '../../shared/src/index.ts'),
      '@todo/api-core': resolve(__dirname, '../api-core/src/index.ts'),
    },
  },
});
