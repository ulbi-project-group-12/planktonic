// Vitest for the NestJS api (D-15). Vite's own transform drops decorator metadata, which Nest's
// DI needs, so unplugin-swc compiles the TypeScript instead (NestJS Vitest recipe).
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    environment: 'node',
    include: ['src/**/*.spec.ts', 'test/**/*.e2e-spec.ts'],
    // Set before AppModule is imported (ConfigModule validates then). No database listens on
    // 127.0.0.1:1, so the e2e spec proves the app boots and fails readiness without one.
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://probe:probe@127.0.0.1:1/probe',
      REDIS_URL: 'redis://127.0.0.1:1',
      JWT_ACCESS_SECRET: 'test-only-access-token-signing-secret',
      JWT_REFRESH_SECRET: 'test-only-refresh-token-signing-secret',
      // base64 of 'test-only-two-factor-key-32bytes' (32 bytes).
      TWO_FACTOR_ENCRYPTION_KEY: 'dGVzdC1vbmx5LXR3by1mYWN0b3Ita2V5LTMyYnl0ZXM=',
    },
  },
});
