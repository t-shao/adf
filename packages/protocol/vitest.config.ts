import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@adf/experiment': fileURLToPath(new URL('../experiment/src/index.ts', import.meta.url)),
      '@adf/kernel': fileURLToPath(new URL('../kernel/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
  },
});
