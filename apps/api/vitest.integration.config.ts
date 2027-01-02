// Integration suite: specs in test/integration/ as *.int-spec.ts run on the UL-132 stand
// (test/integration/support/stand.ts) against real Postgres and Redis: locally the services from
// `pnpm services:up`, in CI the service containers of each `integration-shard` job. Object storage
// (UL-260) is the SeaweedFS of the same stand; storage.int-spec.ts creates its bucket if missing.
//
//   DATABASE_URL=postgresql://app:app_dev_password@127.0.0.1:55432/app_test \
//   REDIS_URL=redis://127.0.0.1:56379/1 S3_ENDPOINT=http://127.0.0.1:58333 \
//   pnpm --filter @app/api test:integration
//
// The stand wipes both stores before every test, so it accepts only a `*_test` database and a
// non-zero Redis database. `pnpm test` (vitest.config.ts) never picks these files up and needs no
// services. The three URLs must be exported: NODE_ENV is test, so nothing reads .env, and a missing
// URL fails the run instead of skipping it, so a misconfigured job cannot pass green.
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';
import { TimeSequencer } from './integration-shards.js';

function required(name: 'DATABASE_URL' | 'REDIS_URL' | 'S3_ENDPOINT'): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`test:integration needs ${name} (see apps/api/README.md "Integration tests")`);
  }
  return value;
}

/** An exported variable, or undefined when it is unset or empty. */
function optional(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === '' ? undefined : value;
}

/** The same gateway under `localhost` when the endpoint says 127.0.0.1, and the reverse. */
function publicAlias(endpoint: string): string {
  const url = new URL(endpoint);
  url.hostname = url.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
  return url.origin;
}

export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    environment: 'node',
    setupFiles: ['test/no-telegram.setup.ts'],
    include: ['test/integration/**/*.int-spec.ts'],
    // One database and one Redis for every spec: run the files one after another.
    fileParallelism: false,
    // CI's `--shard` parts are cut by measured time (integration-shards.ts).
    sequence: { sequencer: TimeSequencer },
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
      // The own AI provider of a workspace (UL-537): the same shape, and one internal host let through.
      AI_KEYS_ENCRYPTION_KEYS: `v1:${Buffer.from('int-test-ai-provider-key-32bytes').toString('base64')}`,
      AI_BYOK_ALLOWED_HOSTS: 'ollama.internal:11434',
      // No bot, whatever the shell exports: a spec that needs one sets a fake token of its own.
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_WEBHOOK_SECRET: '',
      // The store of the stand. The public address names the same gateway by another host, so the
      // storage spec proves a presigned link carries S3_PUBLIC_ENDPOINT and still works. The keys
      // and the bucket default to the dev stand's (compose.yaml), which the CI job uses too.
      S3_ENDPOINT: required('S3_ENDPOINT'),
      S3_PUBLIC_ENDPOINT: optional('S3_PUBLIC_ENDPOINT') ?? publicAlias(required('S3_ENDPOINT')),
      S3_REGION: 'us-east-1',
      S3_BUCKET: optional('S3_TEST_BUCKET') ?? 'app-test',
      S3_ACCESS_KEY_ID: optional('S3_ACCESS_KEY_ID') ?? 'dev-access-key',
      S3_SECRET_ACCESS_KEY: optional('S3_SECRET_ACCESS_KEY') ?? 'dev-secret-key',
      S3_FORCE_PATH_STYLE: 'true',
      // Letters go to the log transport, which the email-link spec intercepts, whatever mail
      // settings the shell exports.
      MAIL_TRANSPORT: 'log',
      // Voice join tokens (UL-441) are signed locally: no LiveKit server is needed. Test-only
      // dummy pair; a LiveKit secret is at least 32 characters.
      LIVEKIT_URL: 'ws://127.0.0.1:7880',
      LIVEKIT_API_KEY: 'integration-test-key',
      LIVEKIT_API_SECRET: 'integration-test-only-livekit-secret',
      LIVEKIT_ROOM_PREFIX: 'int-test',
      // Stage 2 voice protocol (UL-767, ADR-0010): integration suite signs generation identities;
      // stage 1 (`legacy`) paths are covered by unit tests and protocol-specific integration cases.
      VOICE_ACCESS_PROTOCOL: 'generation',
      // System settings (UL-545): a short snapshot TTL, so the spec of a lost settings:changed
      // message waits seconds, not the production 30.
      SETTINGS_SNAPSHOT_MAX_AGE_SECONDS: '5',
      // Support sign-in as a user (UL-550): on, so its spec can start one; off is the default.
      IMPERSONATION_ENABLED: 'true',
    },
  },
});
