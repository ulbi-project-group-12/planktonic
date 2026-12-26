// UL-313: who may connect which GitHub account to which project. Access rules, the store and the
// GitHub client are the real ones; the database, Redis and GitHub itself are stand-ins.
import { generateKeyPairSync } from 'node:crypto';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { HttpException, Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessRepository } from '../../../core/access/access.repository.js';
import { AccessService } from '../../../core/access/access.service.js';
import { ActorContext } from '../../../core/access/actor-context.js';
import type { Env } from '../../../core/config/env.js';
import type { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import { GithubAppService } from '../github-app.service.js';
import type { ProjectReposRepository } from '../project-repos.repository.js';
import type { GithubConnectConnection } from './github-connect.connection.js';
import type { GithubConnectRepository } from './github-connect.repository.js';
import { type BrowserReturn, GithubConnectService, type Step } from './github-connect.service.js';
import { GithubConnectStore, STATE_TTL_MS, TICKET_TTL_MS } from './github-connect.store.js';
import { CLIENT_ID, CLIENT_SECRET, FakeGithub, MemoryRedis } from './github-connect.testing.js';
import { GithubUserClient, type UserInstallation } from './github-user.client.js';

const APP = 'https://app.example.test';
const PROJECT_PAGE = `${APP}/workspaces/acme/projects/WEB`;

/** `projects` maps `slug/KEY` to ids; roles are read on every check, so a test can change them. */
function setup(env: Partial<Env> = {}) {
  const redis = new MemoryRedis();
  const github = new FakeGithub();
  github.installations = [{ id: 11, login: 'acme-org', repositories: [{ id: 1, name: 'web' }] }];
  vi.stubGlobal('fetch', github.fetch);
  const projectRoles: Record<string, 'ADMIN' | 'MEMBER' | undefined> = {
    'alice:web': 'ADMIN',
    'alice:api': 'ADMIN',
    'bob:web': 'ADMIN',
    'mia:web': 'MEMBER',
  };
  const channelMembers = new Set<string>();
  const repo: { connected: Awaited<ReturnType<ProjectReposRepository['findByProject']>> } = {
    connected: null,
  };
  const access = new AccessService({
    // `olga` owns the workspace and is in no project.
    findWorkspaceRole: (userId: string) => Promise.resolve(userId === 'olga' ? 'OWNER' : 'MEMBER'),
    findProjectRole: (userId: string, _workspaceId: string, projectId: string) =>
      Promise.resolve(projectRoles[`${userId}:${projectId}`] ?? null),
    findChannelRole: (userId: string) =>
      Promise.resolve(channelMembers.has(userId) ? 'MEMBER' : null),
    findRepoFacts: (userId: string, id: string) =>
      Promise.resolve(
        repo.connected?.id === id
          ? {
              repo: { ...repo.connected, projectId: 'web' },
              workspaceRole: 'MEMBER',
              projectRole: projectRoles[`${userId}:web`] ?? null,
              channelRole: channelMembers.has(userId) ? 'MEMBER' : null,
            }
          : null,
      ),
  } as unknown as AccessRepository);
  const values: Partial<Env> = {
    APP_PUBLIC_URL: APP,
    NODE_ENV: 'production',
    GITHUB_APP_CLIENT_ID: CLIENT_ID,
    GITHUB_APP_CLIENT_SECRET: CLIENT_SECRET,
    ...env,
  };
  const findRuleTargets = vi.fn(() => Promise.resolve({ review: { name: 'Check' }, done: null }));
  const config = { get: (name: keyof Env) => values[name] } as unknown as ConfigService<Env, true>;
  const saved: UserInstallation[] = [];
  const consume = vi.fn(() => Promise.resolve({ allowed: true }));
  const service = new GithubConnectService(
    config,
    access,
    {
      findProject: (slug: string, key: string) =>
        Promise.resolve(
          slug === 'acme' && ['WEB', 'API'].includes(key)
            ? { projectId: key.toLowerCase(), workspaceId: 'acme-id' }
            : null,
        ),
      // The roles as they are at the moment of the write, like the locked rows.
      saveInstallations: (scope, found, canManage) => {
        const role = projectRoles[`${scope.userId}:${scope.projectId}`] ?? null;
        if (!canManage('MEMBER', role)) return Promise.resolve(role ? 'forbidden' : 'not_found');
        saved.push(...found);
        return Promise.resolve(null);
      },
    } satisfies Pick<
      GithubConnectRepository,
      'findProject' | 'saveInstallations'
    > as unknown as GithubConnectRepository,
    {
      run: (operation: (store: GithubConnectStore) => unknown) =>
        operation(new GithubConnectStore(redis)),
    } as unknown as GithubConnectConnection,
    values.GITHUB_APP_ID
      ? new GithubAppService(config)
      : ({
          enabled: true,
          getAppInfo: () => Promise.resolve({ htmlUrl: 'https://github.com/apps/unit-app' }),
        } as unknown as GithubAppService),
    new GithubUserClient(config),
    { consume } as unknown as RateLimiter,
    {
      findByProject: () => Promise.resolve(repo.connected),
      findRuleTargets,
    } as unknown as ProjectReposRepository,
  );
  return {
    service,
    redis,
    github,
    projectRoles,
    saved,
    consume,
    repo,
    channelMembers,
    findRuleTargets,
  };
}

type Setup = ReturnType<typeof setup>;

/** The cookie header of the browser that received `step`. */
const cookieOf = (step: Step) => step.cookie?.split(';')[0];

const from = (state: string | undefined, cookies: string | undefined): BrowserReturn => ({
  state,
  cookies,
  ip: '203.0.113.7',
});

const stateOf = (step: Step) => new URL(step.url).searchParams.get('state') ?? undefined;

/** The person approves on GitHub, and the browser holding `cookies` follows the redirect back. */
function comeBack({ service, github }: Setup, step: Step, cookies = cookieOf(step)) {
  const { code, state } = github.approve(step.url);
  return service.handleCallback({ ...from(state, cookies), code, error: undefined });
}

function ticketOf(step: Step): string {
  const ticket = new URL(step.url).hash.replace('#github_ticket=', '');
  expect(ticket).toMatch(/^[\w-]{43}$/);
  return ticket;
}

async function refusal(work: Promise<unknown>): Promise<{ status: number; code: unknown }> {
  const error: unknown = await work.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(HttpException);
  const { code } = (error as HttpException).getResponse() as { code: unknown };
  return { status: (error as HttpException).getStatus(), code };
}

const STATE_INVALID = { status: 400, code: 'github.state_invalid' };

let test: Setup;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  test = setup();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('GithubConnectService (UL-313)', () => {
  it('leads an admin through GitHub to the repositories they administer there', async () => {
    test.github.installations = [
      {
        id: 11,
        login: 'acme-org',
        repositories: [
          { id: 1, name: 'web' },
          { id: 2, name: 'only-push', admin: false },
        ],
      },
      { id: 12, login: 'asleep', suspended: true, repositories: [{ id: 3, name: 'x' }] },
    ];
    const start = await test.service.start('acme', 'WEB', 'alice', false);
    expect(new URL(start.url).origin + new URL(start.url).pathname).toBe(
      'https://github.com/login/oauth/authorize',
    );
    expect(start.cookie).toMatch(
      /; HttpOnly; SameSite=Lax; Path=\/api\/github\/connect; Max-Age=600; Secure$/,
    );

    const back = await comeBack(test, start);
    expect(back.url.startsWith(`${PROJECT_PAGE}#`)).toBe(true);
    await expect(test.service.complete('acme', 'WEB', 'alice', ticketOf(back))).resolves.toEqual({
      status: 'choosing',
      url: null,
    });

    await expect(test.service.getConnection('acme', 'WEB', 'alice')).resolves.toEqual({
      status: 'choosing',
      canManage: true,
      candidates: [
        {
          installationId: '11',
          accountLogin: 'acme-org',
          repoId: '1',
          fullName: 'acme-org/web',
          isPrivate: true,
        },
      ],
      truncated: false,
    });
    expect(test.saved.map(({ id }) => id)).toEqual([11]);
  });

  describe('the return from GitHub', () => {
    const invalid = { url: `${APP}/#github_error=github.state_invalid` };

    it('refuses a state used twice the second time', async () => {
      const start = await test.service.start('acme', 'WEB', 'alice', false);
      ticketOf(await comeBack(test, start));
      await expect(comeBack(test, start)).resolves.toEqual(invalid);
    });

    it('refuses an expired, an unknown and a malformed state', async () => {
      const start = await test.service.start('acme', 'WEB', 'alice', false);
      vi.setSystemTime(Date.now() + STATE_TTL_MS);
      await expect(comeBack(test, start)).resolves.toEqual(invalid);
      for (const state of [undefined, 'a'.repeat(43), '../x']) {
        const query = { ...from(state, undefined), code: 'c', error: undefined };
        await expect(test.service.handleCallback(query)).resolves.toEqual(invalid);
      }
    });

    it('refuses a browser that does not hold the nonce cookie of the flow', async () => {
      // Both directions of a passed-on link: the person who opens it did not start the flow, so
      // neither their GitHub account nor the starter's gets any further.
      const attacker = await test.service.start('acme', 'WEB', 'bob', false);
      const victim = await test.service.start('acme', 'API', 'alice', false);
      await expect(comeBack(test, attacker, '')).resolves.toEqual(invalid);
      const again = await test.service.start('acme', 'WEB', 'bob', false);
      await expect(comeBack(test, again, cookieOf(victim))).resolves.toEqual(invalid);
      const renamed = `${cookieOf(again)?.split('=')[0] ?? ''}=${'n'.repeat(43)}`;
      const third = await test.service.start('acme', 'WEB', 'bob', false);
      await expect(comeBack(test, third, renamed)).resolves.toEqual(invalid);
      expect([...test.redis.entries.keys()].filter((key) => key.includes(':ticket:'))).toEqual([]);
    });

    it('leaves the attempt to the browser that started it when another one uses its state', async () => {
      const start = await test.service.start('acme', 'WEB', 'alice', false);
      const install = await test.service.start('acme', 'WEB', 'alice', true);
      const wrong = `${cookieOf(start)?.split('=')[0] ?? ''}=${'n'.repeat(43)}`;
      for (const cookies of ['', wrong]) {
        await expect(comeBack(test, start, cookies)).resolves.toEqual(invalid);
        const query = { ...from(stateOf(install), cookies), setupAction: 'install' };
        await expect(test.service.handleInstalled(query)).resolves.toEqual({ url: `${APP}/` });
      }
      ticketOf(await comeBack(test, start));
      const query = { ...from(stateOf(install), cookieOf(install)), setupAction: 'install' };
      const { url } = await test.service.handleInstalled(query);
      expect(url).toContain('/login/oauth/authorize?');
    });

    it('gives one ticket to two returns at once', async () => {
      const start = await test.service.start('acme', 'WEB', 'alice', false);
      const steps = await Promise.all([comeBack(test, start), comeBack(test, start)]);
      expect(steps.filter(({ url }) => url.includes('#github_ticket='))).toHaveLength(1);
      expect(steps).toContainEqual(invalid);
    });

    it('says that the person cancelled, and issues no ticket', async () => {
      const start = await test.service.start('acme', 'WEB', 'alice', false);
      const query = from(stateOf(start), cookieOf(start));
      const back = await test.service.handleCallback({
        ...query,
        code: undefined,
        error: 'access_denied',
      });
      expect(back.url).toBe(`${PROJECT_PAGE}#github_error=github.authorization_cancelled`);
      expect(back.cookie).toContain('Max-Age=0');
    });

    it('does not call a refusal of the App a cancellation, and logs only its code', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      for (const [error, logged] of [
        ['redirect_uri_mismatch', 'redirect_uri_mismatch'],
        ['application_suspended', 'application_suspended'],
        ['x\ninjected line', 'unknown'],
      ] as const) {
        const start = await test.service.start('acme', 'WEB', 'alice', false);
        const query = from(stateOf(start), cookieOf(start));
        const back = await test.service.handleCallback({ ...query, code: undefined, error });
        expect(back.url).toBe(`${PROJECT_PAGE}#github_error=github.upstream_failed`);
        expect(warn).toHaveBeenLastCalledWith(`GitHub refused the authorize step: ${logged}`);
      }
      warn.mockRestore();
    });

    it('redirects when Redis is out, and does not hide an unexpected fault', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const start = await test.service.start('acme', 'WEB', 'alice', false);
      const take = vi.spyOn(test.redis, 'getDel');
      take.mockRejectedValueOnce(new HttpException('out', 503));
      await expect(comeBack(test, start)).resolves.toEqual({
        url: `${APP}/#github_error=service.unavailable`,
      });
      const fault = new TypeError('a bug');
      take.mockRejectedValueOnce(fault);
      await expect(comeBack(test, start)).rejects.toBe(fault);
      warn.mockRestore();
    });

    it('is limited per address, before the state is spent', async () => {
      const start = await test.service.start('acme', 'WEB', 'alice', false);
      test.consume.mockResolvedValueOnce({ allowed: false });
      await expect(comeBack(test, start)).resolves.toEqual({
        url: `${APP}/#github_error=request.rate_limited`,
      });
      ticketOf(await comeBack(test, start));
      expect(test.consume).toHaveBeenCalledWith([
        expect.objectContaining({ subject: '203.0.113.7' }),
      ]);
    });
  });

  describe('the ticket', () => {
    const issue = async () =>
      ticketOf(await comeBack(test, await test.service.start('acme', 'WEB', 'alice', false)));

    it('is refused to another admin of the project, and is spent by the attempt', async () => {
      const ticket = await issue();
      await expect(refusal(test.service.complete('acme', 'WEB', 'bob', ticket))).resolves.toEqual(
        STATE_INVALID,
      );
      await expect(refusal(test.service.complete('acme', 'WEB', 'alice', ticket))).resolves.toEqual(
        STATE_INVALID,
      );
      expect(test.github.requests).toEqual([]);
    });

    it('is refused for another project of the same admin, and is spent by the attempt', async () => {
      const ticket = await issue();
      await expect(refusal(test.service.complete('acme', 'API', 'alice', ticket))).resolves.toEqual(
        STATE_INVALID,
      );
      await expect(refusal(test.service.complete('acme', 'WEB', 'alice', ticket))).resolves.toEqual(
        STATE_INVALID,
      );
      expect(test.github.requests).toEqual([]);
    });

    it('expires, and works once', async () => {
      const late = await issue();
      vi.setSystemTime(Date.now() + TICKET_TTL_MS);
      await expect(refusal(test.service.complete('acme', 'WEB', 'alice', late))).resolves.toEqual(
        STATE_INVALID,
      );
      const ticket = await issue();
      const results = await Promise.allSettled([
        test.service.complete('acme', 'WEB', 'alice', ticket),
        test.service.complete('acme', 'WEB', 'alice', ticket),
      ]);
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    });

    it('is worth nothing once the admin role is gone', async () => {
      const demoted = await issue();
      test.projectRoles['alice:web'] = 'MEMBER';
      await expect(
        refusal(test.service.complete('acme', 'WEB', 'alice', demoted)),
      ).resolves.toEqual({ status: 403, code: 'github.manage_forbidden' });
      expect(test.github.requests).toEqual([]);
      expect(test.saved).toEqual([]);
      // The attempt spent it: getting the role back does not revive it.
      test.projectRoles['alice:web'] = 'ADMIN';
      await expect(
        refusal(test.service.complete('acme', 'WEB', 'alice', demoted)),
      ).resolves.toEqual(STATE_INVALID);
    });
  });

  it.each([
    ['MEMBER', { status: 403, code: 'github.manage_forbidden' }],
    [undefined, { status: 404, code: 'project.not_found' }],
  ] as const)(
    'keeps nothing when the role becomes %s while GitHub answers',
    async (role, answer) => {
      const start = await test.service.start('acme', 'WEB', 'alice', false);
      const ticket = ticketOf(await comeBack(test, start));
      test.github.beforeAnswer = () => (test.projectRoles['alice:web'] = role);
      await expect(refusal(test.service.complete('acme', 'WEB', 'alice', ticket))).resolves.toEqual(
        answer,
      );
      expect(test.github.requests).not.toEqual([]);
      expect(test.saved).toEqual([]);
      expect([...test.redis.entries.keys()]).toEqual([]);
    },
  );

  describe('without an installation', () => {
    beforeEach(() => {
      test.github.installations = [];
    });

    const complete = async (step: Step) =>
      test.service.complete('acme', 'WEB', 'alice', ticketOf(await comeBack(test, step)));

    it('sends the person to install the App once, never in a circle', async () => {
      const first = await complete(await test.service.start('acme', 'WEB', 'alice', false));
      expect(first.status).toBe('install');
      const install = first as unknown as Step;
      expect(install.url).toMatch(
        /^https:\/\/github\.com\/apps\/unit-app\/installations\/new\?state=[\w-]{43}$/,
      );

      const query = { ...from(stateOf(install), cookieOf(install)), setupAction: 'install' };
      const authorize = await test.service.handleInstalled(query);
      expect(authorize.url).toContain('/login/oauth/authorize?');
      await expect(refusal(complete(authorize))).resolves.toEqual({
        status: 409,
        code: 'github.installation_missing',
      });
      // The state of the installation page is spent too.
      await expect(test.service.handleInstalled(query)).resolves.toEqual({ url: `${APP}/` });
    });

    it('says that an owner must approve a requested installation', async () => {
      const install = await test.service.start('acme', 'WEB', 'alice', true);
      const back = await test.service.handleInstalled({
        ...from(stateOf(install), cookieOf(install)),
        setupAction: 'request',
      });
      expect(back.url).toBe(`${PROJECT_PAGE}#github_error=github.installation_requested`);
    });

    it('does nothing for an installation return without a flow of this browser', async () => {
      const install = await test.service.start('acme', 'WEB', 'alice', true);
      for (const query of [from(undefined, undefined), from(stateOf(install), undefined)]) {
        await expect(
          test.service.handleInstalled({ ...query, setupAction: 'install' }),
        ).resolves.toEqual({ url: `${APP}/` });
      }
    });
  });

  it('says that the App is suspended, not that it is missing', async () => {
    test.github.installations = [{ id: 11, login: 'acme-org', suspended: true, repositories: [] }];
    const start = await test.service.start('acme', 'WEB', 'alice', false);
    const ticket = ticketOf(await comeBack(test, start));
    await expect(refusal(test.service.complete('acme', 'WEB', 'alice', ticket))).resolves.toEqual({
      status: 409,
      code: 'github.installation_suspended',
    });
  });

  describe('when GitHub accepts the connection and never answers', () => {
    const upstreamFailed = { status: 502, code: 'github.upstream_failed' };
    const sockets = new Set<Socket>();
    const silent = createServer((socket) => sockets.add(socket.on('error', () => undefined)));
    const realFetch = globalThis.fetch;
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    let deadlines: number[];

    /** The real App client, with the requests to `stalled` sent to the silent server. */
    function stall(stalled: string): Setup {
      const one = setup({
        GITHUB_APP_ID: '424242',
        GITHUB_APP_PRIVATE_KEY: generateKeyPairSync('rsa', {
          modulusLength: 2048,
          publicKeyEncoding: { type: 'spki', format: 'pem' },
          privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
        }).privateKey,
        GITHUB_APP_WEBHOOK_SECRET: 'unit-webhook-secret-5e18-0123456789abcdef',
      });
      one.github.installations = [];
      const { port } = silent.address() as AddressInfo;
      vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
        (input instanceof Request ? input.url : String(input)) === stalled
          ? realFetch(`http://127.0.0.1:${String(port)}/`, init)
          : one.github.fetch(input, init),
      );
      return one;
    }

    beforeEach(async () => {
      deadlines = [];
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        deadlines.push(ms);
        return realTimeout(50);
      });
      await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => silent.close(resolve));
    });

    it('ends the start of an installation at the deadline', async () => {
      const { service } = stall('https://api.github.com/app');
      await expect(refusal(service.start('acme', 'WEB', 'alice', true))).resolves.toEqual(
        upstreamFailed,
      );
      expect(deadlines).toEqual([20_000]);
    });

    it.each([
      'https://github.com/login/oauth/access_token',
      'https://api.github.com/user/installations?per_page=100&page=1',
      'https://api.github.com/app',
    ])('ends a completion at one deadline for all its requests: %s', async (stalled) => {
      const one = stall(stalled);
      const start = await one.service.start('acme', 'WEB', 'alice', false);
      const ticket = ticketOf(await comeBack(one, start));
      await expect(refusal(one.service.complete('acme', 'WEB', 'alice', ticket))).resolves.toEqual(
        upstreamFailed,
      );
      expect(deadlines).toEqual([20_000]);
    });
  });

  describe('access', () => {
    it('answers 404 outside the project and 403 to a member of it', async () => {
      const outside = { status: 404, code: 'project.not_found' };
      const member = { status: 403, code: 'github.manage_forbidden' };
      const ticket = 't'.repeat(43);
      const { service } = test;
      await expect(refusal(service.start('acme', 'WEB', 'zoe', false))).resolves.toEqual(outside);
      await expect(refusal(service.complete('acme', 'WEB', 'zoe', ticket))).resolves.toEqual(
        outside,
      );
      await expect(refusal(service.getConnection('acme', 'WEB', 'zoe'))).resolves.toEqual(outside);
      await expect(refusal(service.start('acme', 'NOPE', 'alice', false))).resolves.toEqual(
        outside,
      );
      await expect(refusal(service.start('acme', 'WEB', 'mia', false))).resolves.toEqual(member);
      await expect(refusal(service.complete('acme', 'WEB', 'mia', ticket))).resolves.toEqual(
        member,
      );
    });

    it('shows candidates only to the admin who went through GitHub, while they manage', async () => {
      const start = await test.service.start('acme', 'WEB', 'alice', false);
      await test.service.complete('acme', 'WEB', 'alice', ticketOf(await comeBack(test, start)));
      await expect(test.service.getConnection('acme', 'WEB', 'bob')).resolves.toEqual({
        status: 'disconnected',
        canManage: true,
      });
      test.projectRoles['alice:web'] = 'MEMBER';
      await expect(test.service.getConnection('acme', 'WEB', 'alice')).resolves.toEqual({
        status: 'disconnected',
        canManage: false,
      });
    });

    it('refuses a support session acting as the admin', async () => {
      const impersonation = { id: 'imp', adminUserId: 'support', parentSessionId: 'parent' };
      const { status } = await ActorContext.run(
        () => refusal(test.service.start('acme', 'WEB', 'alice', false)),
        impersonation,
      );
      expect(status).toBe(403);
    });
  });

  describe('a connected repository (UL-314)', () => {
    const channel = {
      id: 'channel',
      name: 'prs',
      type: 'PUBLIC' as 'PUBLIC' | 'PRIVATE',
      workspaceId: 'acme-id',
      projectId: 'web',
      archivedAt: null,
    };
    const connected = {
      id: 'connection',
      repoId: 7n,
      fullName: 'acme-org/web',
      isPrivate: true,
      visibility: 'PROJECT' as 'PROJECT' | 'CHANNEL',
      rules: {},
    };
    const managed = {
      visibility: 'PROJECT',
      rules: { prOpenedToReview: true, prMergedToDone: true },
      ruleTargets: { review: { name: 'Check' }, done: null },
    };
    const closed = { ...channel, type: 'PRIVATE' as const };

    it('is shown to a manager in place of the candidates, also with connecting switched off', async () => {
      const one = setup({ GITHUB_APP_CLIENT_ID: undefined });
      one.repo.connected = { ...connected, notifyChannel: channel };
      await expect(one.service.getConnection('acme', 'WEB', 'bob')).resolves.toEqual({
        status: 'connected',
        canManage: true,
        repository: {
          repoId: '7',
          fullName: 'acme-org/web',
          isPrivate: true,
          url: 'https://github.com/acme-org/web',
        },
        notifyChannel: { id: 'channel', name: 'prs', isArchived: false },
        ...managed,
      });
    });

    it('reads a broken switch as its default and reports it once, without it (UL-316)', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const rules = { prOpenedToReview: false, prMergedToDone: 'secret' };
      test.repo.connected = { ...connected, rules, notifyChannel: channel };
      for (let read = 0; read < 2; read += 1) {
        const seen = await test.service.getConnection('acme', 'WEB', 'bob');
        expect(seen.rules).toEqual({ prOpenedToReview: false, prMergedToDone: true });
      }
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        'Broken move rules read as defaults: connection connection',
      );
      warn.mockRestore();
    });

    it.each([null, 'off', []])(
      'reads stored rules of %j as the defaults (UL-316)',
      async (rules) => {
        const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        test.repo.connected = { ...connected, rules, notifyChannel: channel };
        const seen = await test.service.getConnection('acme', 'WEB', 'bob');
        expect(seen.rules).toEqual({ prOpenedToReview: true, prMergedToDone: true });
        expect(warn).toHaveBeenCalledOnce();
        warn.mockRestore();
      },
    );

    it('gives a manager the stored switches and the column of each move (UL-316)', async () => {
      const rules = { prMergedToDone: false, later: 'kept' };
      test.repo.connected = { ...connected, rules, notifyChannel: channel };
      const seen = await test.service.getConnection('acme', 'WEB', 'bob');
      // Only the switches this version knows go out.
      expect(seen.rules).toStrictEqual({ prOpenedToReview: true, prMergedToDone: false });
      expect(seen.ruleTargets).toEqual(managed.ruleTargets);
      expect(test.findRuleTargets).toHaveBeenCalledExactlyOnceWith('web');
    });

    it('is shown to a member who may see it, without what only a manager needs (UL-315)', async () => {
      const read = () => test.service.getConnection('acme', 'WEB', 'mia');
      const shown = {
        status: 'connected',
        canManage: false,
        repository: {
          repoId: '7',
          fullName: 'acme-org/web',
          isPrivate: true,
          url: 'https://github.com/acme-org/web',
        },
      };
      const named = { id: 'channel', name: 'prs', isArchived: false };
      test.repo.connected = { ...connected, notifyChannel: channel };
      await expect(read()).resolves.toEqual({ ...shown, notifyChannel: named });
      // The project sees the repository, but a closed channel is named only to its readers.
      test.repo.connected = { ...connected, notifyChannel: closed };
      await expect(read()).resolves.toEqual({ ...shown, notifyChannel: null });
      test.channelMembers.add('mia');
      test.repo.connected = { ...connected, visibility: 'CHANNEL', notifyChannel: closed };
      await expect(read()).resolves.toEqual({ ...shown, notifyChannel: named });
    });

    it('tells a member who may not see it the same as without a repository (UL-315)', async () => {
      const read = () => test.service.getConnection('acme', 'WEB', 'mia');
      const none = await read();
      expect(none).toEqual({ status: 'disconnected', canManage: false });
      for (const notifyChannel of [closed, null]) {
        test.repo.connected = { ...connected, visibility: 'CHANNEL', notifyChannel };
        await expect(read()).resolves.toEqual(none);
        // A manager outside the channel still sees what they manage.
        await expect(test.service.getConnection('acme', 'WEB', 'bob')).resolves.toMatchObject({
          status: 'connected',
          visibility: 'CHANNEL',
          notifyChannel: null,
        });
      }
    });

    it('answers a member who starts connecting 403, not that a repository is connected', async () => {
      test.repo.connected = { ...connected, notifyChannel: channel };
      await expect(refusal(test.service.start('acme', 'WEB', 'mia', false))).resolves.toEqual({
        status: 403,
        code: 'github.manage_forbidden',
      });
    });

    it('does not name even a public channel to a workspace admin outside the project', async () => {
      test.repo.connected = { ...connected, notifyChannel: channel };
      await expect(test.service.getConnection('acme', 'WEB', 'olga')).resolves.toMatchObject({
        status: 'connected',
        canManage: true,
        repository: { fullName: 'acme-org/web' },
        notifyChannel: null,
      });
    });

    it('stops another trip to GitHub at the start and at the end', async () => {
      const ticket = ticketOf(
        await comeBack(test, await test.service.start('acme', 'WEB', 'alice', false)),
      );
      test.repo.connected = { ...connected, notifyChannel: channel };
      const refused = { status: 409, code: 'github.project_already_connected' };
      for (const install of [false, true]) {
        await expect(refusal(test.service.start('acme', 'WEB', 'alice', install))).resolves.toEqual(
          refused,
        );
      }
      // Somebody else's ticket still says nothing about the project.
      await expect(
        refusal(test.service.complete('acme', 'WEB', 'alice', 't'.repeat(43))),
      ).resolves.toEqual(STATE_INVALID);
      await expect(refusal(test.service.complete('acme', 'WEB', 'alice', ticket))).resolves.toEqual(
        refused,
      );
      expect(test.github.requests).toEqual([]);
      expect(test.saved).toEqual([]);
    });

    it('does not name a closed channel to a manager outside it, nor a channel that is gone', async () => {
      for (const notifyChannel of [closed, null]) {
        test.repo.connected = { ...connected, notifyChannel };
        const { status, notifyChannel: shown } = await test.service.getConnection(
          'acme',
          'WEB',
          'bob',
        );
        expect([status, shown]).toEqual(['connected', null]);
      }
      test.channelMembers.add('bob');
      test.repo.connected = { ...connected, notifyChannel: closed };
      const own = await test.service.getConnection('acme', 'WEB', 'bob');
      expect(own.notifyChannel?.name).toBe('prs');
    });
  });

  it('answers 503 without the client id and secret, and still shows the project', async () => {
    const { service } = setup({ GITHUB_APP_CLIENT_ID: undefined });
    const unavailable = { status: 503, code: 'service.unavailable' };
    await expect(refusal(service.start('acme', 'WEB', 'alice', false))).resolves.toEqual(
      unavailable,
    );
    await expect(
      refusal(service.complete('acme', 'WEB', 'alice', 't'.repeat(43))),
    ).resolves.toEqual(unavailable);
    await expect(service.getConnection('acme', 'WEB', 'alice')).resolves.toEqual({
      status: 'unavailable',
      canManage: true,
    });
  });
});
