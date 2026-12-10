#!/usr/bin/env node
// Runs the Playwright harness against the local dev services or the CI service containers.
// The harness uses its own database, Redis logical DB and ports, so a developer's `pnpm dev`
// can keep running beside it. It never drops or truncates data: tests create unique rows.
import { execFileSync, execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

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
  TWO_FACTOR_ENCRYPTION_KEY:
    process.env.E2E_TWO_FACTOR_ENCRYPTION_KEY ??
    Buffer.from('e2e-only-two-factor-key-32-bytes').toString('base64'),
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
  // Prototype routes off, as in production: e2e/tests/prototypes-hidden.spec.ts checks the 404
  // (UL-471). `next dev` would otherwise serve them.
  ENABLE_PROTOTYPES: 'false',
  NEXT_TELEMETRY_DISABLED: '1',
  E2E_BASE_URL: `http://127.0.0.1:${webPort}`,
  E2E_WEB_PORT: webPort,
  E2E_API_PORT: apiPort,
};

function exitOfFailure() {
  process.exit(1);
}

function run(command, args) {
  try {
    execFileSync(command, args, { cwd: root, env: childEnv, stdio: 'inherit' });
  } catch {
    exitOfFailure();
  }
}

/**
 * Quotes one argument for cmd.exe: inside double quotes `|`, `&`, `<`, `>` and spaces are literal,
 * and a double quote is written twice.
 * @param {string} arg
 */
function cmdQuote(arg) {
  return /^[\w@./:=+-]+$/u.test(arg) ? arg : `"${arg.replaceAll('"', '""')}"`;
}

/**
 * Runs pnpm from the repository root with an argument array and no shell where possible, so
 * Playwright arguments such as `--grep "TOTP|backup"` keep their boundaries. Started as
 * `pnpm e2e`, `npm_execpath` names the running pnpm: a JS CLI runs under this Node, a native
 * binary (`pnpm.exe` too) directly. Only a Windows `.cmd` shim needs a shell; there each argument
 * is quoted for cmd.exe.
 * @param {string[]} args
 */
function pnpm(args) {
  const options = { cwd: root, env: childEnv, stdio: 'inherit' };
  const current = process.env.npm_execpath ?? '';
  const isPnpm = /(?:^|[\\/])pnpm(?:\.exe|\.c?js)?$/iu.test(current);
  try {
    if (isPnpm && /\.c?js$/iu.test(current)) {
      execFileSync(process.execPath, [current, ...args], options);
    } else if (isPnpm) {
      execFileSync(current, args, options);
    } else if (process.platform === 'win32') {
      execSync(['pnpm', ...args].map(cmdQuote).join(' '), options);
    } else {
      execFileSync('pnpm', args, options);
    }
  } catch {
    exitOfFailure();
  }
}

if (!isCi) {
  run('docker', ['compose', 'up', '-d']);
  run('docker', ['compose', 'wait', 's3-init']);
}

pnpm(['--filter', '@app/contracts', 'build']);
pnpm(['--filter', '@app/e2e', 'exec', 'node', 'scripts/ensure-database.mjs']);
pnpm(['db:migrate']);
pnpm(['db:seed']);
pnpm(['--filter', '@app/e2e', 'exec', 'node', 'scripts/clear-rate-limits.mjs']);
const playwrightArgs = process.argv.slice(2);
if (playwrightArgs[0] === '--') playwrightArgs.shift();
pnpm(['--filter', '@app/e2e', 'run', 'test:e2e', ...playwrightArgs]);
