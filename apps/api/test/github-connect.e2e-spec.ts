// UL-313 over HTTP on the whole AppModule, without a database: the redirects carry no token, code
// or client secret and are neither cached nor passed on as a referrer, and no log line holds any
// secret of the flow. Postgres, Redis and GitHub are stand-ins; the rules have their own specs.
import { generateKeyPairSync } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { GithubConnectStore } from '../src/modules/github/connect/github-connect.store.js';
import {
  CLIENT_ID,
  CLIENT_SECRET,
  FakeGithub,
  MemoryRedis,
  USER_TOKEN,
} from '../src/modules/github/connect/github-connect.testing.js';

const PROJECT = '/api/workspaces/acme/projects/WEB/github';
const user = { id: 'alice', name: 'A', email: 'a@example.test', tz: 'UTC', locale: 'en' };

let app: INestApplication;
let base: string;
const github = new FakeGithub();
const originalWrite = process.stdout.write;
const written: string[] = [];

beforeAll(async () => {
  Object.assign(process.env, {
    API_LOG_LEVEL: 'trace',
    APP_PUBLIC_URL: 'https://app.example.test',
    GITHUB_APP_ID: '424242',
    GITHUB_APP_WEBHOOK_SECRET: 'e2e-webhook-secret-5e18-0123456789abcdef',
    GITHUB_APP_PRIVATE_KEY: generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    }).privateKey,
    GITHUB_APP_CLIENT_ID: CLIENT_ID,
    GITHUB_APP_CLIENT_SECRET: CLIENT_SECRET,
  });
  process.stdout.write = (chunk: unknown) => {
    written.push(String(chunk));
    return true;
  };
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    return /^https:\/\/(api\.)?github\.com\//.test(url)
      ? github.fetch(input, init)
      : realFetch(input, init);
  });

  const { AppModule } = await import('../src/app.module.js');
  const { configureApp } = await import('../src/app.setup.js');
  const { AccessRepository } = await import('../src/core/access/access.repository.js');
  const { RateLimiter } = await import('../src/core/rate-limit/rate-limiter.js');
  const { AccessTokenVerifier } = await import('../src/modules/auth/access-token.verifier.js');
  const { GithubConnectConnection } =
    await import('../src/modules/github/connect/github-connect.connection.js');
  const { GithubConnectRepository } =
    await import('../src/modules/github/connect/github-connect.repository.js');
  const { ProjectReposRepository } =
    await import('../src/modules/github/project-repos.repository.js');
  const store = new GithubConnectStore(new MemoryRedis());
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(AccessTokenVerifier)
    .useValue({
      verify: (token?: string) =>
        Promise.resolve(
          token && { user: { ...user, emailVerified: true }, sessionId: 's', impersonation: null },
        ),
    })
    .overrideProvider(AccessRepository)
    .useValue({
      findWorkspaceRole: () => Promise.resolve('MEMBER'),
      findProjectRole: () => Promise.resolve('ADMIN'),
    })
    .overrideProvider(RateLimiter)
    .useValue({ consume: () => Promise.resolve({ allowed: true }) })
    .overrideProvider(GithubConnectConnection)
    .useValue({ run: (operation: (one: GithubConnectStore) => unknown) => operation(store) })
    .overrideProvider(GithubConnectRepository)
    .useValue({
      findProject: () => Promise.resolve({ projectId: 'web', workspaceId: 'acme' }),
      saveInstallations: () => Promise.resolve(),
    })
    .overrideProvider(ProjectReposRepository)
    .useValue({ findByProject: () => Promise.resolve(null) })
    .compile();
  app = configureApp(moduleRef.createNestApplication({ logger: false }));
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
}, 60_000);

afterAll(async () => {
  await app.close();
  process.stdout.write = originalWrite;
  vi.unstubAllGlobals();
});

/** As the local web app's rewrite passes a request on: the browser's host is in a header. */
const post = (path: string, body: object, host = 'app.example.test') =>
  fetch(`${base}${PROJECT}${path}`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer unit',
      'content-type': 'application/json',
      'x-forwarded-host': host,
    },
    body: JSON.stringify(body),
  });

const browse = (path: string, cookie = '') =>
  fetch(`${base}/api/github/connect/${path}`, { redirect: 'manual', headers: { cookie } });

it('takes an admin through GitHub and leaves no secret in an answer or a log line', async () => {
  github.installations = [{ id: 11, login: 'acme', repositories: [{ id: 1, name: 'web' }] }];

  const started = await post('/connect', {});
  expect(started.status).toBe(200);
  const cookie = started.headers.get('set-cookie')?.split(';')[0] ?? '';
  const nonce = cookie.split('=')[1] ?? '';
  const { url } = (await started.json()) as { url: string };
  expect(new URL(url).searchParams.get('redirect_uri')).toBe(
    'https://app.example.test/api/github/connect/callback',
  );
  const { code, state } = github.approve(url);

  // A return address in the query is not followed, and the installation id is not believed.
  const query = `code=${code}&state=${state}&installation_id=99&next=https://evil.example&redirect_uri=https://evil.example`;
  const returned = await browse(`callback?${query}`, cookie);
  expect(returned.status).toBe(302);
  expect(returned.headers.get('cache-control')).toBe('no-store');
  expect(returned.headers.get('referrer-policy')).toBe('no-referrer');
  const location = returned.headers.get('location') ?? '';
  const ticket = location.split('#github_ticket=')[1] ?? '';
  expect(location).toBe(
    `https://app.example.test/workspaces/acme/projects/WEB#github_ticket=${ticket}`,
  );

  const completed = await post('/connect/complete', { ticket });
  const completedBody = await completed.text();
  expect(JSON.parse(completedBody)).toEqual({ status: 'choosing', url: null });
  const connection = await fetch(`${base}${PROJECT}`, {
    headers: { authorization: 'Bearer unit' },
  });
  const connectionBody = await connection.text();
  expect(connectionBody).toContain('"fullName":"acme/web"');
  expect(connectionBody).not.toContain('"99"');

  // The failing paths log too.
  await browse(`callback?${query}`, cookie);
  await browse(`installed?state=${state}&installation_id=99&setup_action=install`, cookie);
  await post('/connect/complete', { ticket });

  const answers = [location, completedBody, connectionBody].join('\n');
  for (const secret of [USER_TOKEN, CLIENT_SECRET, code, state, nonce]) {
    expect(secret.length).toBeGreaterThan(8);
    expect(answers).not.toContain(secret);
  }
  const logs = written.join('');
  expect(logs).toContain('/api/github/connect/callback');
  for (const secret of [USER_TOKEN, CLIENT_SECRET, code, state, nonce, ticket]) {
    expect(logs).not.toContain(secret);
  }
});

it('starts and finishes only on the canonical host, where the cookie belongs', async () => {
  for (const [path, body] of [
    ['/connect', {}],
    ['/connect/complete', { ticket: 't'.repeat(43) }],
  ] as const) {
    const response = await post(path, body, 'www.example.test');
    expect(response.status).toBe(400);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(((await response.json()) as { code: string }).code).toBe('request.invalid');
  }
});

it('sends a return without a flow to the start page, uncached', async () => {
  const response = await browse('installed?installation_id=99&setup_action=install');
  expect(response.headers.get('location')).toBe('https://app.example.test/');
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
});

it('needs a session for everything but the two returns', async () => {
  for (const [method, path] of [
    ['GET', ''],
    ['POST', '/connect'],
    ['POST', '/connect/complete'],
    ['PUT', '/repository'],
    ['PATCH', ''],
    ['DELETE', '/repository'],
  ] as const) {
    expect((await fetch(`${base}${PROJECT}${path}`, { method })).status).toBe(401);
  }
});
