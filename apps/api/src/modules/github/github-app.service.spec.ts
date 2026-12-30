// UL-312: the App client against a stand-in GitHub. The key pair is generated here (never a real
// App key), and every GitHub answer comes from a stubbed `fetch`: @octokit/request looks up
// `globalThis.fetch` per request, so no network call leaves the test.
import {
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  verify,
} from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Env, validateEnv } from '../../core/config/env.js';
import { GithubAppService } from './github-app.service.js';

// Object storage is required since UL-260; any well-formed values do.
const S3_ENV = {
  S3_ENDPOINT: 'http://127.0.0.1:58333',
  S3_PUBLIC_ENDPOINT: 'https://files.example.test',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'app-dev',
  S3_ACCESS_KEY_ID: 'test-access-key',
  S3_SECRET_ACCESS_KEY: 'test-secret-key',
};

const APP_ID = '424242';
const INSTALLATION_ID = 31337;
const WEBHOOK_SECRET = 'unit-webhook-secret-5e18-0123456789abcdef';
const INSTALLATION_TOKEN = 'ghs_unitInstallationToken5e18';

// GitHub generates PKCS#1 ("BEGIN RSA PRIVATE KEY"), so the test does too.
let privateKeyPem: string;
let publicKeyPem: string;

beforeAll(() => {
  const pair = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  privateKeyPem = pair.privateKey;
  publicKeyPem = pair.publicKey;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const DATABASE_URL = 'postgresql://u:p@localhost:5432/db';
const REDIS_URL = 'redis://localhost:6379';

/** The service over a validated env, as ConfigModule would hand it. */
function serviceFor(raw: Record<string, unknown>): GithubAppService {
  const env = validateEnv({ DATABASE_URL, REDIS_URL, ...S3_ENV, ...raw });
  const config = {
    get: (name: keyof Env) => env[name],
  } as unknown as ConfigService<Env, true>;
  return new GithubAppService(config);
}

function configuredService(privateKey = privateKeyPem): GithubAppService {
  return serviceFor({
    GITHUB_APP_ID: APP_ID,
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_APP_WEBHOOK_SECRET: WEBHOOK_SECRET,
  });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

interface SeenRequest {
  method: string;
  url: string;
  authorization: string | null;
}

/**
 * A request GitHub never answers. It ends as `fetch` does: at once when the signal has aborted before
 * the call, which a short deadline can on a slow machine, since signing the JWT comes first. It
 * listens on the caller's signal: one derived by a `Request` made here could be collected.
 */
function neverAnswers(init: RequestInit | undefined): Promise<never> {
  const signal = init?.signal;
  if (!signal) throw new Error('The request has no deadline');
  return new Promise((_, reject) => {
    const abort = () => {
      reject(signal.reason as Error);
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

/** A stand-in for api.github.com: answers the App endpoints and records every request. */
function stubGithub(handler?: (request: SeenRequest) => Response | undefined) {
  const seen: SeenRequest[] = [];
  const fetchStub = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const entry = {
      method: request.method,
      url: request.url,
      authorization: request.headers.get('authorization'),
    };
    seen.push(entry);
    const custom = handler?.(entry);
    if (custom) return Promise.resolve(custom);
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/app') {
      return Promise.resolve(
        json(200, {
          id: Number(APP_ID),
          slug: 'unit-dev-app',
          name: 'Unit dev App',
          html_url: 'https://github.com/apps/unit-dev-app',
          owner: { login: 'unit' },
          permissions: { pull_requests: 'read', checks: 'read', actions: 'read', metadata: 'read' },
          events: ['pull_request'],
        }),
      );
    }
    if (
      request.method === 'POST' &&
      path === `/app/installations/${String(INSTALLATION_ID)}/access_tokens`
    ) {
      return Promise.resolve(
        json(201, {
          token: INSTALLATION_TOKEN,
          expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          permissions: { pull_requests: 'read', metadata: 'read' },
          repository_selection: 'selected',
        }),
      );
    }
    if (request.method === 'GET' && path === '/installation/repositories') {
      return Promise.resolve(
        json(200, { total_count: 1, repositories: [{ id: 1, full_name: 'unit/empty' }] }),
      );
    }
    return Promise.resolve(json(404, { message: 'Not Found' }));
  });
  vi.stubGlobal('fetch', fetchStub);
  return seen;
}

/** Checks the App JWT GitHub would receive: RS256, signed by our key, issued for our App. */
function expectAppJwt(authorization: string | null): void {
  expect(authorization).toMatch(/^bearer /i);
  const jwt = (authorization ?? '').replace(/^bearer /i, '');
  const [header = '', payload = '', signature = ''] = jwt.split('.');
  expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toMatchObject({ alg: 'RS256' });
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Record<string, number>;
  expect(String(claims.iss)).toBe(APP_ID);
  // GitHub refuses a JWT that lives longer than 10 minutes.
  expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBeLessThanOrEqual(10 * 60 + 60);
  expect(
    verify(
      'RSA-SHA256',
      Buffer.from(`${header}.${payload}`),
      createPublicKey(publicKeyPem),
      Buffer.from(signature, 'base64url'),
    ),
  ).toBe(true);
}

describe('GithubAppService', () => {
  it('reads the App from GitHub with a JWT signed by the configured key', async () => {
    const seen = stubGithub();
    const service = configuredService();

    expect(service.enabled).toBe(true);
    await expect(service.getAppInfo()).resolves.toEqual({
      id: Number(APP_ID),
      slug: 'unit-dev-app',
      name: 'Unit dev App',
      htmlUrl: 'https://github.com/apps/unit-dev-app',
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'GET', url: 'https://api.github.com/app' });
    expectAppJwt(seen[0]?.authorization ?? null);
  });

  it('accepts the key on one line with \\n escapes, as an env file carries it', async () => {
    const seen = stubGithub();
    const service = configuredService(privateKeyPem.trim().replace(/\n/g, '\\n'));

    await expect(service.getAppInfo()).resolves.toMatchObject({ id: Number(APP_ID) });
    expectAppJwt(seen[0]?.authorization ?? null);
  });

  it('authenticates as an installation through its access token, issued once', async () => {
    const seen = stubGithub();
    const service = configuredService();

    const octokit = await service.getInstallationOctokit(INSTALLATION_ID);
    const { data } = await octokit.request('GET /installation/repositories');
    expect(data.repositories.map((repository) => repository.full_name)).toEqual(['unit/empty']);

    // @octokit/app caches the installation token: a second client issues no new one.
    const again = await service.getInstallationOctokit(INSTALLATION_ID);
    await again.request('GET /installation/repositories');

    const tokenRequests = seen.filter((request) => request.url.endsWith('/access_tokens'));
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0]?.url).toBe(
      `https://api.github.com/app/installations/${String(INSTALLATION_ID)}/access_tokens`,
    );
    expectAppJwt(tokenRequests[0]?.authorization ?? null);
    const repositoryRequests = seen.filter((request) =>
      request.url.endsWith('/installation/repositories'),
    );
    expect(repositoryRequests).toHaveLength(2);
    for (const request of repositoryRequests) {
      expect(request.authorization).toBe(`token ${INSTALLATION_TOKEN}`);
    }
  });

  it('keeps the private key and the webhook secret out of a GitHub error', async () => {
    stubGithub(() => json(401, { message: 'A JSON web token could not be decoded' }));
    const service = configuredService();

    const error: unknown = await service.getAppInfo().then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(Error);
    const dump = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack ?? ''}`;
    const keyBody = privateKeyPem.split('\n')[1] ?? '';
    expect(keyBody.length).toBeGreaterThan(20);
    expect(dump).not.toContain(keyBody);
    expect(dump).not.toContain(WEBHOOK_SECRET);
  });

  it('signs with a PKCS#8 key that carries text around the PEM block', async () => {
    const seen = stubGithub();
    // What `openssl pkcs12 -nodes` prints: Node parses it, the JWT signer alone would not.
    const pkcs8 = createPrivateKey(privateKeyPem).export({ type: 'pkcs8', format: 'pem' });
    const service = configuredService(
      `Bag Attributes\n    friendlyName: unit-dev-app\nKey Attributes: <No Attributes>\n${pkcs8}`,
    );

    const octokit = await service.getInstallationOctokit(INSTALLATION_ID);
    await octokit.request('GET /installation/repositories');

    const tokenRequests = seen.filter((request) => request.url.endsWith('/access_tokens'));
    expect(tokenRequests).toHaveLength(1);
    expectAppJwt(tokenRequests[0]?.authorization ?? null);
  });

  describe('findInstallationRepository (UL-314)', () => {
    const find = (repoId = 1, signal = AbortSignal.timeout(5_000)) =>
      configuredService().findInstallationRepository(INSTALLATION_ID, repoId, signal);
    const repository = { id: 1, full_name: 'unit/web', private: true };
    const listing = (repositories: unknown[]) => (request: SeenRequest) =>
      request.url.endsWith('/installation/repositories') ? json(200, { repositories }) : undefined;

    it('asks with a token of this installation for this repository alone', async () => {
      const seen = stubGithub(listing([repository]));
      await expect(find()).resolves.toEqual({ fullName: 'unit/web', isPrivate: true });
      const [issue, list] = seen;
      expect(issue?.url).toBe(
        `https://api.github.com/app/installations/${String(INSTALLATION_ID)}/access_tokens`,
      );
      expectAppJwt(issue?.authorization ?? null);
      const [input, init] = vi.mocked(fetch).mock.calls[0]!;
      await expect(new Request(input, init).json()).resolves.toEqual({
        repository_ids: [1],
        permissions: { metadata: 'read' },
      });
      expect(list?.authorization).toBe(`Bearer ${INSTALLATION_TOKEN}`);
      expect(seen).toHaveLength(2);
    });

    it('does not find a repository the installation does not list', async () => {
      stubGithub(listing([{ ...repository, id: 2 }]));
      await expect(find()).resolves.toBeNull();
    });

    it.each([
      [404, 'Not Found'],
      [422, 'There is at least one repository that does not exist or is not accessible'],
      [403, 'This installation has been suspended'],
    ])('does not find a repository when the token is refused with %d', async (status, message) => {
      stubGithub(() => json(status, { message }));
      await expect(find()).resolves.toBeNull();
    });

    it.each([401, 403, 500])('answers 502 to %d, quoting nothing', async (status) => {
      for (const path of ['/access_tokens', '/installation/repositories']) {
        stubGithub(({ url }) => (url.endsWith(path) ? json(status, { message: 'No' }) : undefined));
        const error: unknown = await find().catch((reason: unknown) => reason);
        expect(error).toMatchObject({ status: 502 });
        expect(JSON.stringify(error) + String((error as Error).cause)).not.toContain('ghs_');
      }
    });

    it.each(['/access_tokens', '/installation/repositories'])(
      'gives up at the deadline when %s never answers',
      async (path) => {
        stubGithub(listing([repository]));
        const answer = globalThis.fetch;
        vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
          if (!new Request(input, init).url.endsWith(path)) return answer(input, init);
          return neverAnswers(init);
        });
        await expect(find(1, AbortSignal.timeout(50))).rejects.toMatchObject({ status: 502 });
        // A deadline that passed before the request was made.
        await expect(find(1, AbortSignal.abort())).rejects.toMatchObject({ status: 502 });
      },
    );
  });

  describe('findPullRequest (UL-334)', () => {
    const find = (signal = AbortSignal.timeout(5_000)) =>
      configuredService().findPullRequest(INSTALLATION_ID, 1, 7, signal);
    const pull = { number: 7, title: 'Login' };
    /** The repository has been renamed since: only GitHub knows the new name. */
    const github =
      (answer: () => Response = () => json(200, pull)) =>
      ({ url }: SeenRequest) => {
        if (url.endsWith('/installation/repositories')) {
          return json(200, { repositories: [{ id: 1, full_name: 'unit/new', private: true }] });
        }
        return url.includes('/pulls/') ? answer() : undefined;
      };

    it('asks for the number in the repository as it is named now, with a token for it alone', async () => {
      const seen = stubGithub(github());
      await expect(find()).resolves.toEqual({
        repository: { fullName: 'unit/new', isPrivate: true },
        pullRequest: pull,
      });
      const [input, init] = vi.mocked(fetch).mock.calls[0]!;
      await expect(new Request(input, init).json()).resolves.toEqual({
        repository_ids: [1],
        permissions: { metadata: 'read', pull_requests: 'read' },
      });
      expect(seen).toHaveLength(3);
      expect(seen[2]).toEqual({
        method: 'GET',
        url: 'https://api.github.com/repos/unit/new/pulls/7',
        authorization: `Bearer ${INSTALLATION_TOKEN}`,
      });
      expect(vi.mocked(fetch).mock.calls[2]![1]).toMatchObject({ redirect: 'error' });
    });

    it('finds nothing without the repository or the number', async () => {
      stubGithub(github(() => json(404, { message: 'Not Found' })));
      await expect(find()).resolves.toBeNull();
      const seen = stubGithub(({ url }) =>
        url.endsWith('/access_tokens') ? json(422, { message: 'No' }) : undefined,
      );
      await expect(find()).resolves.toBeNull();
      expect(seen).toHaveLength(1);
    });

    it.each([301, 403, 429, 500])('answers 502 to %d, quoting nothing', async (status) => {
      stubGithub(github(() => json(status, { message: 'No' })));
      const error: unknown = await find().catch((reason: unknown) => reason);
      expect(error).toMatchObject({ status: 502 });
      expect(JSON.stringify(error) + String((error as Error).cause)).not.toContain('ghs_');
    });

    it('answers 502 when GitHub does not answer in time', async () => {
      stubGithub(github());
      const answer = globalThis.fetch;
      vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
        if (!new Request(input, init).url.includes('/pulls/')) return answer(input, init);
        return neverAnswers(init);
      });
      await expect(find(AbortSignal.timeout(50))).rejects.toMatchObject({ status: 502 });
    });
  });

  it('answers 503 without the GITHUB_APP_* variables and calls nobody', async () => {
    const seen = stubGithub();
    const service = serviceFor({});

    expect(service.enabled).toBe(false);
    // A rejection, not a synchronous throw: `.catch()` and `Promise.all` callers see it too.
    const thrown = await service.getInstallationOctokit(INSTALLATION_ID).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(thrown).toBeInstanceOf(HttpException);
    expect((thrown as HttpException).getStatus()).toBe(503);
    expect((thrown as HttpException).getResponse()).toMatchObject({
      code: 'service.unavailable',
      message: 'GitHub integration is unavailable',
    });
    expect(seen).toHaveLength(0);
  });

  it('answers 503 to a webhook signature check without the variables (UL-317)', () => {
    const service = serviceFor({});
    expect(() => service.verifyWebhookSignature(Buffer.from('{}'), 'sha256=00')).toThrow(
      HttpException,
    );
  });

  it('checks a webhook signature with the configured secret (UL-317)', () => {
    const service = configuredService();
    const body = Buffer.from('{"zen":"Design for failure."}');
    const signature = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')}`;
    expect(service.verifyWebhookSignature(body, signature)).toBe(true);
    expect(service.verifyWebhookSignature(Buffer.from('{}'), signature)).toBe(false);
  });
});
