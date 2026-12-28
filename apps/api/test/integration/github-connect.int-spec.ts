// Connecting GitHub on real Postgres and Redis (UL-313): roles from the database, one-time states
// and tickets across two replicas, the stored installations. GitHub is a stand-in behind `fetch`.
import { randomUUID } from 'node:crypto';
import {
  CompleteGithubConnectResponseSchema,
  GithubConnectionResponseSchema,
  HttpErrorResponse,
  StartGithubConnectResponseSchema,
} from '@app/contracts';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeGithub } from '../../src/modules/github/connect/github-connect.testing.js';
import { authorization } from './support/http.js';
import { waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

await vi.hoisted(async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  Object.assign(process.env, {
    GITHUB_APP_ID: '424242',
    GITHUB_APP_WEBHOOK_SECRET: 'int-webhook-secret-5e18-0123456789abcdef',
    GITHUB_APP_PRIVATE_KEY: generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    }).privateKey,
    // CLIENT_ID and CLIENT_SECRET of github-connect.testing.ts, which cannot be imported here.
    GITHUB_APP_CLIENT_ID: 'Iv23unit313',
    GITHUB_APP_CLIENT_SECRET: 'unit-client-secret-313',
  });
});

const github = new FakeGithub();
const realFetch = globalThis.fetch;
vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === 'https://api.github.com/app') {
    return Promise.resolve(
      Response.json({ id: 424242, name: 'Unit', html_url: 'https://github.com/apps/unit-app' }),
    );
  }
  return /^https:\/\/(api\.)?github\.com\//.test(url)
    ? github.fetch(input, init)
    : realFetch(input, init);
});

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  github.installations = [{ id: 11, login: 'acme-org', repositories: [{ id: 1, name: 'web' }] }];
});

async function fixture() {
  const person = (label: string) =>
    stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: label,
        email: `${label}-${randomUUID()}@example.test`,
        passwordHash: '!',
      },
    });
  const [admin, member, outsider] = await Promise.all([
    person('padmin'),
    person('pmember'),
    person('outsider'),
  ]);
  const slug = `it-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: [admin, member, outsider].map(({ id }) => ({ userId: id, role: 'MEMBER' })),
      },
    },
  });
  const project = await stand.prisma.project.create({
    data: {
      workspaceId: workspace.id,
      key: 'WEB',
      name: 'Website',
      members: {
        create: [
          { userId: admin.id, role: 'ADMIN' },
          { userId: member.id, role: 'MEMBER' },
        ],
      },
    },
  });
  return { slug, project, admin, member, outsider };
}

/** A request to the project's `/github` routes; `replica` picks the api instance. */
async function call(slug: string, userId: string, path = '', body?: object, replica = 0) {
  const app = stand.apps[replica]!;
  return fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/github${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      authorization: await authorization(app, userId),
      'content-type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function visit(path: string, cookie: string, replica = 0): Promise<Response> {
  const response = await fetch(
    `${await stand.apps[replica]!.getUrl()}/api/github/connect/${path}`,
    { redirect: 'manual', headers: { cookie } },
  );
  expect(response.status).toBe(302);
  return response;
}

const locationOf = (response: Response) => response.headers.get('location') ?? '';

const browse = async (...args: Parameters<typeof visit>) => locationOf(await visit(...args));

const cookieOf = (response: Response) => response.headers.get('set-cookie')?.split(';')[0] ?? '';

/** Starts a flow and approves it on GitHub: the callback's path and the browser's cookie. */
async function approved(slug: string, userId: string) {
  const response = await call(slug, userId, '/connect', {});
  expect(response.status).toBe(200);
  const { url } = StartGithubConnectResponseSchema.parse(await response.json());
  const { code, state } = github.approve(url);
  return { path: `callback?code=${code}&state=${state}`, cookie: cookieOf(response) };
}

async function ticketFor(slug: string, userId: string): Promise<string> {
  const { path, cookie } = await approved(slug, userId);
  const ticket = (await browse(path, cookie, 1)).split('#github_ticket=')[1];
  expect(ticket).toBeDefined();
  return ticket ?? '';
}

async function errorOf(response: Response) {
  return [response.status, HttpErrorResponse.parse(await response.json()).code];
}

describe('connecting GitHub on the stand (UL-313)', () => {
  it('leads an admin to their repositories across two replicas and stores the installation', async () => {
    const { slug, admin, member } = await fixture();
    const ticket = await ticketFor(slug, admin.id);
    expect((await call(slug, admin.id, '/connect/complete', { ticket })).status).toBe(200);

    const own = GithubConnectionResponseSchema.parse(
      await (await call(slug, admin.id, '', undefined, 1)).json(),
    );
    expect(own).toMatchObject({ status: 'choosing', candidates: [{ fullName: 'acme-org/web' }] });
    await expect((await call(slug, member.id)).json()).resolves.toEqual({
      status: 'disconnected',
      canManage: false,
    });
    await expect(stand.prisma.githubInstallation.findMany()).resolves.toMatchObject([
      { id: 11n, accountId: 1011n, accountLogin: 'acme-org', accountType: 'Organization' },
    ]);

    // Coming back later updates the same row.
    github.installations[0]!.login = 'acme-renamed';
    const again = await ticketFor(slug, admin.id);
    expect((await call(slug, admin.id, '/connect/complete', { ticket: again })).status).toBe(200);
    await expect(stand.prisma.githubInstallation.findMany()).resolves.toMatchObject([
      { id: 11n, accountLogin: 'acme-renamed' },
    ]);
  });

  it('a project member gets 403 and a workspace member outside the project 404', async () => {
    const { slug, member, outsider } = await fixture();
    const ticket = 't'.repeat(43);
    for (const [path, body] of [
      ['/connect', {}],
      ['/connect/complete', { ticket }],
    ] as const) {
      const denied = await errorOf(await call(slug, member.id, path, body));
      expect(denied).toEqual([403, 'github.manage_forbidden']);
      const hidden = await errorOf(await call(slug, outsider.id, path, body));
      expect(hidden).toEqual([404, 'project.not_found']);
    }
    expect((await call(slug, outsider.id)).status).toBe(404);
  });

  it('an admin whose role is removed between start and finish gets 403', async () => {
    const { slug, project, admin } = await fixture();
    const ticket = await ticketFor(slug, admin.id);
    await stand.prisma.projectMember.updateMany({
      where: { projectId: project.id, userId: admin.id },
      data: { role: 'MEMBER' },
    });
    const response = await call(slug, admin.id, '/connect/complete', { ticket });
    expect(await errorOf(response)).toEqual([403, 'github.manage_forbidden']);
    await expect(stand.prisma.githubInstallation.count()).resolves.toBe(0);
  });

  it('a role removed while GitHub answers: the write waits for it and stores nothing', async () => {
    const { slug, project, admin } = await fixture();
    const ticket = await ticketFor(slug, admin.id);
    const { response } = await stand.prisma.$transaction(
      async (tx) => {
        const [holder] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid`;
        await tx.projectMember.updateMany({
          where: { projectId: project.id, userId: admin.id },
          data: { role: 'MEMBER' },
        });
        // Not committed yet: the check before GitHub still sees an admin.
        const pending = call(slug, admin.id, '/connect/complete', { ticket });
        pending.catch(() => undefined);
        await waitFor(async () => {
          if ((await waitingOn(stand.prisma, holder!.pid)) === null) {
            throw new Error('The write does not wait for the membership row yet');
          }
        });
        return { response: pending };
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );
    expect(await errorOf(await response)).toEqual([403, 'github.manage_forbidden']);
    await expect(stand.prisma.githubInstallation.count()).resolves.toBe(0);
  });

  it('two callbacks with one state, and two completions with one ticket: one wins', async () => {
    const { slug, admin } = await fixture();
    const { path, cookie } = await approved(slug, admin.id);
    const locations = await Promise.all([browse(path, cookie, 0), browse(path, cookie, 1)]);
    const tickets = locations.flatMap((url) => url.split('#github_ticket=')[1] ?? []);
    expect(tickets).toHaveLength(1);
    expect(
      locations.filter((url) => url.endsWith('#github_error=github.state_invalid')),
    ).toHaveLength(1);

    const body = { ticket: tickets[0] };
    const answers = await Promise.all([
      call(slug, admin.id, '/connect/complete', body, 0),
      call(slug, admin.id, '/connect/complete', body, 1),
    ]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 400]);
  });

  it('an installation return with a forged id shows nothing of it, and does not loop', async () => {
    const { slug, admin } = await fixture();
    github.installations = [];
    const ticket = await ticketFor(slug, admin.id);
    const first = await call(slug, admin.id, '/connect/complete', { ticket });
    const next = CompleteGithubConnectResponseSchema.parse(await first.json());
    expect(next.status).toBe('install');
    const state = new URL(next.url ?? '').searchParams.get('state') ?? '';

    const installed = await visit(
      `installed?installation_id=99&setup_action=install&state=${state}`,
      cookieOf(first),
    );
    const { code, state: again } = github.approve(locationOf(installed));
    const back = await browse(`callback?code=${code}&state=${again}`, cookieOf(installed));
    const second = await call(slug, admin.id, '/connect/complete', {
      ticket: back.split('#github_ticket=')[1],
    });
    expect(await errorOf(second)).toEqual([409, 'github.installation_missing']);
    await expect((await call(slug, admin.id)).json()).resolves.toEqual({
      status: 'disconnected',
      canManage: true,
    });
    await expect(stand.prisma.githubInstallation.count()).resolves.toBe(0);
  });

  it('an installation return without a state changes nothing', async () => {
    const location = await browse('installed?installation_id=99&setup_action=install', '');
    expect(new URL(location).pathname + new URL(location).hash).toBe('/');
    await expect(stand.prisma.githubInstallation.count()).resolves.toBe(0);
  });
});
