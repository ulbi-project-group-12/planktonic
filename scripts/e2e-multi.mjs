#!/usr/bin/env node
// Runs the multi-instance Playwright tests (UL-197) against the realtime compose stand: two api
// replicas and the web app behind Traefik with the sticky cookie `io_srv` (compose.yaml, profile
// `realtime`), the same topology as production. Tests named `*.multi.spec.ts` run here; the
// ordinary `pnpm e2e` harness (one api, dev servers) never runs them.
//
//   pnpm e2e:multi [playwright args]   build and start the stand, migrate, seed, run the tests
//   pnpm e2e:multi down                stop the stand and remove its volumes and built images
//
// The stand is a compose project of its own (`app-e2e-multi`) with its own ports, volumes and
// database, so it never touches the developer's `app` stack or the `pnpm e2e` database. It stays
// up after a run, so the next run starts in seconds; `down` removes it.
//
// Every variable compose.yaml interpolates is set here, so a developer's `.env` (which compose
// would read otherwise) cannot move the stand onto other ports, secrets or a real mail server.
// Override the project or the ports with E2E_MULTI_PROJECT and E2E_MULTI_*_PORT.
import { fileURLToPath } from 'node:url';
import { runners } from './e2e-run.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

/**
 * @param {string} name
 * @param {string} fallback
 */
function value(name, fallback) {
  const current = process.env[name];
  return current === undefined || current === '' ? fallback : current;
}

const project = value('E2E_MULTI_PROJECT', 'app-e2e-multi');
if (!/^[a-z0-9][a-z0-9_-]*$/u.test(project)) {
  console.error(`e2e:multi: E2E_MULTI_PROJECT must be a compose project name, got ${project}`);
  process.exit(2);
}
const ports = {
  postgres: value('E2E_MULTI_POSTGRES_PORT', '55291'),
  redis: value('E2E_MULTI_REDIS_PORT', '56291'),
  s3: value('E2E_MULTI_S3_PORT', '58391'),
  traefik: value('E2E_MULTI_TRAEFIK_PORT', '58491'),
  mailpitSmtp: value('E2E_MULTI_MAILPIT_SMTP_PORT', '51291'),
  mailpitUi: value('E2E_MULTI_MAILPIT_UI_PORT', '58591'),
};
for (const [name, port] of Object.entries(ports)) {
  if (!/^[1-9]\d{0,4}$/u.test(port) || Number(port) > 65_535) {
    console.error(`e2e:multi: the ${name} port must be a TCP port number, got ${port}`);
    process.exit(2);
  }
}

// Dev-only values of a throwaway local stand; none of them is a real secret.
const postgres = { user: 'app', password: 'app_e2e_multi_password', database: 'app' };
const databaseUrl = `postgresql://${postgres.user}:${postgres.password}@127.0.0.1:${ports.postgres}/${postgres.database}`;
const redisUrl = `redis://127.0.0.1:${ports.redis}/0`;
const baseUrl = `http://127.0.0.1:${ports.traefik}`;

const env = {
  ...process.env,
  COMPOSE_PROJECT_NAME: project,
  POSTGRES_USER: postgres.user,
  POSTGRES_PASSWORD: postgres.password,
  POSTGRES_DB: postgres.database,
  POSTGRES_PORT: ports.postgres,
  REDIS_PORT: ports.redis,
  S3_PORT: ports.s3,
  S3_ACCESS_KEY_ID: 'e2e-access-key',
  S3_SECRET_ACCESS_KEY: 'e2e-secret-key',
  S3_BUCKET: 'app-e2e',
  MAILPIT_SMTP_PORT: ports.mailpitSmtp,
  MAILPIT_UI_PORT: ports.mailpitUi,
  TRAEFIK_PORT: ports.traefik,
  JWT_ACCESS_SECRET: 'e2e-multi-access-token-secret-for-playwright-tests',
  JWT_REFRESH_SECRET: 'e2e-multi-refresh-token-secret-for-playwright-tests',
  // E2E-only dummy key: 32 ASCII bytes, base64-encoded here so no key literal sits in the repo.
  TWO_FACTOR_ENCRYPTION_KEYS: `v1:${Buffer.from('e2e-only-two-factor-key-32-bytes').toString('base64')}`,
  TWO_FACTOR_ENCRYPTION_KEY: '',
  ENABLE_PROTOTYPES: 'false',
  // The host-side steps (migrate, seed, clearing rate limits) reach the stand's published ports.
  DATABASE_URL: databaseUrl,
  REDIS_URL: redisUrl,
  E2E_MULTI_BASE_URL: baseUrl,
  // Tests that register an account read its letter back (e2e/support/mailpit.ts).
  E2E_MAILPIT_API_URL: `http://127.0.0.1:${ports.mailpitUi}`,
  E2E_MULTI_INSTANCES: '2',
};

const { run, pnpm } = runners({ cwd: root, env });
const compose = ['compose', '--profile', 'realtime'];

const args = process.argv.slice(2);
if (args[0] === '--') args.shift();

if (args[0] === 'down') {
  run('docker', [...compose, 'down', '--volumes', '--rmi', 'local']);
  process.exit(0);
}

// The worker runs too: notification tests wait for the jobs mentions enqueue. The api depends on
// Postgres, Redis and Mailpit, so `--wait` returns once they and both replicas are healthy.
run('docker', [
  ...compose,
  'up',
  '--detach',
  '--build',
  '--wait',
  '--wait-timeout',
  value('E2E_MULTI_WAIT_SECONDS', '300'),
  'api',
  'worker',
  'web',
  'traefik',
]);

pnpm(['--filter', '@app/contracts', 'build']);
pnpm(['db:migrate']);
pnpm(['db:seed']);
pnpm(['--filter', '@app/e2e', 'exec', 'node', 'scripts/clear-rate-limits.mjs']);
console.log(`e2e:multi: stand ${project} at ${baseUrl}`);
pnpm(['--filter', '@app/e2e', 'run', 'test:e2e:multi', ...args]);
