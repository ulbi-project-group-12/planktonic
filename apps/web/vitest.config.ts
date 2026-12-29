import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      // Tests read contracts from source, so `pnpm --filter @app/web test` needs no contracts build
      // first (its package `default` export is dist/). Next.js still uses the built package.
      '@app/contracts': fileURLToPath(
        new URL('../../packages/contracts/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./vitest.setup.ts'],
    // The last two sit beside the root files they test.
    include: ['src/**/*.test.{ts,tsx}', 'next.config.test.ts', 'instrumentation-client.test.ts'],
  },
});
