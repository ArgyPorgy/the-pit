import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts'],
    setupFiles: ['apps/server/test/setup.ts'],
    environment: 'node',
    testTimeout: 20000,
  },
});
