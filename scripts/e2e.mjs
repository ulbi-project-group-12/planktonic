#!/usr/bin/env node
// Runs the Playwright harness against the local dev services or the CI service containers.
// The harness uses its own database, Redis logical DB and ports, so a developer's `pnpm dev`
// can keep running beside it. It never drops or truncates data: tests create unique rows.
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { runners, webBuildEnv, webMode } from './e2e-run.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const isCi = process.env.CI === 'true' || process.env.CI === '1';
const envFile = join(root, '.env');
const fileEnv = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {};

function value(name, fallback) {
  const current = process.env[name] ?? fileEnv[name];
  return current === undefined || current === '' ? fallback : current;
}

function encoded(value) {
  return encodeURIComponent(value);
}

const postgresHost = value('E2E_POSTGRES_HOST', '127.0.0.1');
const postgresPort = value('E2E_POSTGRES_PORT', isCi ? '5432' : value('POSTGRES_PORT', '55432'));
const postgresUser = value('POSTGRES_USER', 'app');
const postgresPassword = value('POSTGRES_PASSWORD', isCi ? 'app_ci_password' : 'app_dev_password');
const postgresDatabase = value('E2E_POSTGRES_DB', 'app_e2e');
const databaseUrl =
  process.env.E2E_DATABASE_URL ??
  `postgresql://${encoded(postgresUser)}:${encoded(postgresPassword)}@${postgresHost}:${postgresPort}/${postgresDatabase}`;

const redisHost = value('E2E_REDIS_HOST', '127.0.0.1');
const redisPort = value('E2E_REDIS_PORT', isCi ? '6379' : value('REDIS_PORT', '56379'));
const redisDatabase = value('E2E_REDIS_DB', '2');
const redisUrl = process.env.E2E_REDIS_URL ?? `redis://${redisHost}:${redisPort}/${redisDatabase}`;

// The run creates a database, applies migrations and seeds it, so it refuses any host but this
// machine before touching anything; a deliberate remote stand opts in with E2E_ALLOW_NONLOCAL.
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
if (process.env.E2E_ALLOW_NONLOCAL !== 'true') {
  for (const [name, url] of [
    ['database', databaseUrl],
    ['Redis', redisUrl],
  ]) {
    const { hostname } = new URL(url);
    if (!LOOPBACK.has(hostname)) {
      console.error(
        `e2e: the ${name} host ${hostname} is not loopback; set E2E_ALLOW_NONLOCAL=true for a deliberate remote stand`,
      );
      process.exit(1);
    }
  }
}

const webPort = value('E2E_WEB_PORT', '3100');
const apiPort = value('E2E_API_PORT', '3101');
const web = webMode(value('E2E_WEB', 'dev'));

const childEnv = {
  ...process.env,
  NODE_ENV: 'development',
  DATABASE_URL: databaseUrl,
  REDIS_URL: redisUrl,
  API_PORT: apiPort,
  API_HOST: '127.0.0.1',
  API_METRICS_ENABLED: 'false',
  API_BEHIND_TRAEFIK: 'false',
  API_LOG_LEVEL: value('E2E_API_LOG_LEVEL', 'warn'),
  JWT_ACCESS_SECRET:
    process.env.E2E_JWT_ACCESS_SECRET ?? 'e2e-access-token-secret-for-playwright-tests',
  JWT_REFRESH_SECRET:
    process.env.E2E_JWT_REFRESH_SECRET ?? 'e2e-refresh-token-secret-for-playwright-tests',
  // E2E-only dummy key: 32 ASCII bytes, base64-encoded here so no key literal sits in the repo.
  TWO_FACTOR_ENCRYPTION_KEYS:
    process.env.E2E_TWO_FACTOR_ENCRYPTION_KEYS ??
    `v1:${Buffer.from('e2e-only-two-factor-key-32-bytes').toString('base64')}`,
  TWO_FACTOR_ENCRYPTION_KEY: '',
  // Keep the recovery delay well above the cancellation steps (5 minutes instead of 24 hours) so
  // cancelling a request never races the worker; the completion test moves executeAt into the past
  // and promotes the worker job explicitly.
  TWO_FACTOR_RECOVERY_DELAY_SECONDS: '300',
  // Letters go to the loopback Mailpit, never outside: a RESEND_API_KEY or SMTP_URL in a
  // developer's .env must not make a test registration mail anyone, so the transport and the
  // server are pinned here and the tests read the letters back through the Mailpit API.
  MAIL_TRANSPORT: 'smtp',
  SMTP_URL: `smtp://127.0.0.1:${value('E2E_MAILPIT_SMTP_PORT', isCi ? '51025' : value('MAILPIT_SMTP_PORT', '51025'))}`,
  E2E_MAILPIT_API_URL: `http://127.0.0.1:${value('E2E_MAILPIT_UI_PORT', isCi ? '58025' : value('MAILPIT_UI_PORT', '58025'))}`,
  MAIL_FROM: 'E2E Tests <noreply@e2e.test>',
  APP_PUBLIC_URL: `http://127.0.0.1:${webPort}`,
  NEXT_PUBLIC_API_MOCKING: '',
  // Object storage (UL-260): the api refuses to start without it. Pinned to the dev stand's
  // SeaweedFS (compose.yaml), so a developer's .env cannot point the tests at another store;
  // nothing connects until a test touches a file.
  S3_ENDPOINT: process.env.E2E_S3_ENDPOINT ?? `http://127.0.0.1:${value('S3_PORT', '58333')}`,
  S3_PUBLIC_ENDPOINT:
    process.env.E2E_S3_ENDPOINT ?? `http://127.0.0.1:${value('S3_PORT', '58333')}`,
  S3_REGION: 'us-east-1',
  S3_BUCKET: process.env.E2E_S3_BUCKET ?? 'app-dev',
  S3_ACCESS_KEY_ID: process.env.E2E_S3_ACCESS_KEY_ID ?? 'dev-access-key',
  S3_SECRET_ACCESS_KEY: process.env.E2E_S3_SECRET_ACCESS_KEY ?? 'dev-secret-key',
  S3_FORCE_PATH_STYLE: 'true',
  // A download link lives 5 s here instead of 120 (UL-273): e2e/tests/file-access.spec.ts checks
  // that an expired link serves nothing without waiting two minutes. The test reads the same value.
  FILE_DOWNLOAD_URL_TTL_SECONDS: '5',
  // A GitHub App that does not exist (UL-336): the webhook route then takes the deliveries the
  // tests sign with this secret, visible here because it protects nothing but the throwaway
  // stand. The key is new on every start and only has to parse. No client id and secret, so
  // connecting stays unavailable and nothing on the stand calls GitHub.
  GITHUB_APP_ID: '1',
  GITHUB_APP_WEBHOOK_SECRET: 'e2e-only-github-webhook-secret-for-signed-fixtures',
  GITHUB_APP_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
    type: 'pkcs8',
    format: 'pem',
  }),
  GITHUB_APP_CLIENT_ID: '',
  GITHUB_APP_CLIENT_SECRET: '',
  // Prototype routes off, as in production: e2e/tests/prototypes-hidden.spec.ts checks the 404
  // (UL-471). `next dev` would otherwise serve them; a build does not.
  ENABLE_PROTOTYPES: 'false',
  NEXT_TELEMETRY_DISABLED: '1',
  E2E_BASE_URL: `http://127.0.0.1:${webPort}`,
  E2E_WEB_PORT: webPort,
  E2E_API_PORT: apiPort,
  E2E_WEB: web,
};

const { run, pnpm } = runners({ cwd: root, env: childEnv });

if (!isCi) {
  run('docker', ['compose', 'up', '-d']);
  run('docker', ['compose', 'wait', 's3-init']);
}

pnpm(['--filter', '@app/contracts', 'build']);
pnpm(['--filter', '@app/e2e', 'exec', 'node', 'scripts/ensure-database.mjs']);
pnpm(['db:migrate']);
pnpm(['db:seed']);
pnpm(['--filter', '@app/e2e', 'exec', 'node', 'scripts/clear-rate-limits.mjs']);
if (web === 'build') {
  // Built here and not by Playwright, so no test and no server timeout pays for it (UL-932).
  const started = Date.now();
  runners({ cwd: root, env: webBuildEnv(childEnv) }).pnpm(['--filter', '@app/web', 'build']);
  console.log(`e2e: the web build took ${Math.round((Date.now() - started) / 1000)} s`);
  // The standalone server ships without these two, as in apps/web/Dockerfile.
  const app = join(root, 'apps/web');
  const server = join(app, '.next/standalone/apps/web');
  cpSync(join(app, '.next/static'), join(server, '.next/static'), { recursive: true });
  cpSync(join(app, 'public'), join(server, 'public'), { recursive: true });
}
const playwrightArgs = process.argv.slice(2);
if (playwrightArgs[0] === '--') playwrightArgs.shift();
pnpm(['--filter', '@app/e2e', 'run', 'test:e2e', ...playwrightArgs]);
