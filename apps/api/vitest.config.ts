// Vitest for the NestJS api (D-15). Vite's own transform drops decorator metadata, which Nest's
// DI needs, so unplugin-swc compiles the TypeScript instead (NestJS Vitest recipe).
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    environment: 'node',
    setupFiles: ['test/no-telegram.setup.ts'],
    include: ['src/**/*.spec.ts', 'load/**/*.spec.ts', 'test/*.spec.ts', 'test/**/*.e2e-spec.ts'],
    // UL-764: the e2e specs boot the whole AppModule in beforeAll. With every spec file running
    // in its own worker the cold boot does not fit the 10 s default hookTimeout on a slow machine
    // (Windows especially), while it passes in isolation and in CI. The timeout bounds nothing the
    // assertions check — a boot is meant to finish — so only a genuinely hanging hook reports later.
    hookTimeout: 60_000,
    // Set before AppModule is imported (ConfigModule validates then). No database listens on
    // 127.0.0.1:1, so the e2e spec proves the app boots and fails readiness without one.
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://probe:probe@127.0.0.1:1/probe',
      REDIS_URL: 'redis://127.0.0.1:1',
      JWT_ACCESS_SECRET: 'test-only-access-token-signing-secret',
      JWT_REFRESH_SECRET: 'test-only-refresh-token-signing-secret',
      // Test-only dummy key: 32 ASCII bytes, base64-encoded here so no key literal sits in the repo.
      TWO_FACTOR_ENCRYPTION_KEYS: `v1:${Buffer.from('test-only-two-factor-key-32bytes').toString('base64')}`,
      // Pin the legacy spelling unset too: an exported developer key must not make tests ambiguous.
      TWO_FACTOR_ENCRYPTION_KEY: '',
      // Pin Telegram bot env unset as well: an exported bot token without its webhook secret would
      // otherwise fail TELEGRAM_WEBHOOK_SECRET pairing validation in AppModule/WorkerModule specs.
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_WEBHOOK_SECRET: '',
      // No store listens on 127.0.0.1:1 either; the S3 clients connect only on a request.
      S3_ENDPOINT: 'http://127.0.0.1:1',
      S3_PUBLIC_ENDPOINT: 'http://files.test.invalid',
      S3_REGION: 'us-east-1',
      S3_BUCKET: 'unit-test',
      S3_ACCESS_KEY_ID: 'unit-test-access-key',
      S3_SECRET_ACCESS_KEY: 'unit-test-secret-key',
      S3_FORCE_PATH_STYLE: 'true',
    },
  },
});
