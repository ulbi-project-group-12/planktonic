// Integration suite: specs in test/integration/ as *.int-spec.ts run on the UL-132 stand
// (test/integration/support/stand.ts) against real Postgres and Redis: locally the services from
// `pnpm services:up`, in CI the service containers of the `integration` job.
//
//   DATABASE_URL=postgresql://app:app_dev_password@127.0.0.1:55432/app_test \
//   REDIS_URL=redis://127.0.0.1:56379/1 pnpm --filter @app/api test:integration
//
// The stand wipes both stores before every test, so it accepts only a `*_test` database and a
// non-zero Redis database. `pnpm test` (vitest.config.ts) never picks these files up and needs no
// services. Both URLs must be exported: NODE_ENV is test, so nothing reads .env, and a missing
// URL fails the run instead of skipping it, so a misconfigured job cannot pass green.
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

function required(name: 'DATABASE_URL' | 'REDIS_URL'): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`test:integration needs ${name} (see apps/api/README.md "Integration tests")`);
  }
  return value;
}

export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    environment: 'node',
    include: ['test/integration/**/*.int-spec.ts'],
    // One database and one Redis for every spec: run the files one after another.
    fileParallelism: false,
    testTimeout: 15_000,
    hookTimeout: 20_000,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: required('DATABASE_URL'),
      REDIS_URL: required('REDIS_URL'),
      JWT_ACCESS_SECRET: 'integration-test-only-access-token-secret',
      JWT_REFRESH_SECRET: 'integration-test-only-refresh-token-secret',
      // Test-only dummy keys (32 ASCII bytes each), base64-encoded here so no key literal sits in
      // the repo. v2 is current while v1 stays configured, so the suite exercises rotation reads.
      TWO_FACTOR_ENCRYPTION_KEYS: `v2:${Buffer.from('fedcba9876543210fedcba9876543210').toString('base64')},v1:${Buffer.from('int-test-two-factor-key-32-bytes').toString('base64')}`,
      // Pin the legacy spelling unset too: an exported developer key must not make tests ambiguous.
      TWO_FACTOR_ENCRYPTION_KEY: '',
      // Letters go to the log transport, which the email-link spec intercepts, whatever mail
      // settings the shell exports.
      MAIL_TRANSPORT: 'log',
      // System settings (UL-545): a short snapshot TTL, so the spec of a lost settings:changed
      // message waits seconds, not the production 30.
      SETTINGS_SNAPSHOT_MAX_AGE_SECONDS: '5',
      // Support sign-in as a user (UL-550): on, so its spec can start one; off is the default.
      IMPERSONATION_ENABLED: 'true',
    },
  },
});
