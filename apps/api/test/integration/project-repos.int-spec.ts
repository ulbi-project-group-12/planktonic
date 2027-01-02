// Choosing a project's repository and notification channel on real Postgres and Redis (UL-314):
// the unique rules, the second access check under the locks, and what happens to the connection
// when a row it points to goes away. GitHub is a stand-in behind `fetch`.
import { randomUUID } from 'node:crypto';
import { GithubConnectionResponseSchema, HttpErrorResponse } from '@app/contracts';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { GithubConnectStore } from '../../src/modules/github/connect/github-connect.store.js';
import { authorization } from './support/http.js';
import { impersonate } from './support/impersonate.js';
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
    GITHUB_APP_CLIENT_ID: 'Iv23unit314',
    GITHUB_APP_CLIENT_SECRET: 'unit-client-secret-314',
  });
});

const INSTALLATION = 11;
const INSTALLATION_TOKEN = 'ghs_intInstallationToken314';
/** What the installation has on GitHub now. */
let onGithub: { id: number; full_name: string; private: boolean }[] = [];

const realFetch = globalThis.fetch;
vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === `https://api.github.com/app/installations/${String(INSTALLATION)}/access_tokens`) {
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const token = { token: INSTALLATION_TOKEN, expires_at: expiresAt, permissions: {} };
    return Promise.resolve(Response.json(token, { status: 201 }));
  }
  if (url === 'https://api.github.com/installation/repositories') {
    return Promise.resolve(Response.json({ repositories: onGithub }));
  }
  return realFetch(input, init);
});

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(async () => {
  onGithub = [1, 2].map((id) => ({ id, full_name: `acme/repo-${String(id)}`, private: true }));
  await stand.prisma.githubInstallation.create({
    data: {
      id: INSTALLATION,
      accountId: 1011,
      accountLogin: 'acme',
      accountType: 'Organization',
    },
  });
});

function person(label: string) {
  return stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: label,
      email: `${label}-${randomUUID()}@example.test`,
      passwordHash: '!',
    },
  });
}

/** Both repositories are in the person's own list, as after the connect flow (UL-313). */
async function offer(projectId: string, userId: string): Promise<void> {
  await new GithubConnectStore(stand.redis).saveChoice(projectId, userId, {
    candidates: ['1', '2'].map((repoId) => ({
      installationId: String(INSTALLATION),
      accountLogin: 'acme',
      repoId,
      fullName: `acme/repo-${repoId}`,
      isPrivate: true,
    })),
    truncated: false,
  });
}

/** A workspace of its own: an owner outside the project, two project admins, a member. */
async function fixture() {
  const [owner, admin, second, member, outsider] = await Promise.all(
    ['owner', 'admin', 'second', 'member', 'outsider'].map(person),
  );
  const slug = `it-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: [
          { userId: owner!.id, role: 'OWNER' },
          ...[admin!, second!, member!, outsider!].map(({ id }) => ({
            userId: id,
            role: 'MEMBER' as const,
          })),
        ],
      },
    },
  });
  const project = (key: string) =>
    stand.prisma.project.create({
      data: {
        workspaceId: workspace.id,
        key,
        name: key,
        members: {
          create: [
            { userId: admin!.id, role: 'ADMIN' },
            { userId: second!.id, role: 'ADMIN' },
            { userId: member!.id, role: 'MEMBER' },
          ],
        },
      },
    });
  const web = await project('WEB');
  const channel = (data: Partial<Prisma.ChannelUncheckedCreateInput> = {}) =>
    stand.prisma.channel.create({
      data: {
        workspaceId: workspace.id,
        projectId: web.id,
        type: 'PUBLIC',
        name: `c-${randomUUID().slice(0, 8)}`,
        createdById: owner!.id,
        ...data,
      },
    });
  await offer(web.id, admin!.id);
  await offer(web.id, second!.id);
  return {
    slug,
    web,
    project,
    channel,
    prs: await channel(),
    owner: owner!,
    admin: admin!,
    second: second!,
    member: member!,
    outsider: outsider!,
  };
}

interface Target {
  slug: string;
  key?: string;
  replica?: number;
}

async function send(
  method: string,
  { slug, key = 'WEB', replica = 0 }: Target,
  userId: string,
  path: string,
  body?: object,
) {
  const app = stand.apps[replica]!;
  return fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/${key}/github${path}`, {
    method,
    headers: {
      authorization: await authorization(app, userId),
      'content-type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

const connect = (target: Target, userId: string, notifyChannelId: string, repoId = '1') =>
  send('PUT', target, userId, '/repository', { repoId, notifyChannelId });
const change = (target: Target, userId: string, notifyChannelId: string) =>
  send('PATCH', target, userId, '', { notifyChannelId });
const showTo = (target: Target, userId: string, visibility: 'PROJECT' | 'CHANNEL') =>
  send('PATCH', target, userId, '', { visibility, repoId: '1' });
const setRules = (target: Target, userId: string, rules: object) =>
  send('PATCH', target, userId, '', { rules, repoId: '1' });
const disconnect = (target: Target, userId: string) =>
  send('DELETE', target, userId, '/repository');
const read = async (target: Target, userId: string) =>
  GithubConnectionResponseSchema.parse(await (await send('GET', target, userId, '')).json());

async function errorOf(response: Response) {
  return [response.status, HttpErrorResponse.parse(await response.json()).code];
}

async function expectInvalidChannel(response: Response) {
  expect(response.status).toBe(400);
  expect(await response.text()).toContain('github.notify_channel_invalid');
}

/** Holds `write` uncommitted until `request` waits for it, then commits and returns the answer. */
async function overtaken(
  write: (tx: Prisma.TransactionClient) => Promise<unknown>,
  request: () => Promise<Response>,
): Promise<Response> {
  const { response } = await stand.prisma.$transaction(
    async (tx) => {
      const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await write(tx);
      const pending = request();
      pending.catch(() => undefined);
      await waitFor(async () => {
        if ((await waitingOn(stand.prisma, holder!.pid)) === null) {
          throw new Error('The request does not wait for the held row yet');
        }
      });
      return { response: pending };
    },
    { timeout: LOCK_HOLD_TIMEOUT_MS },
  );
  return response;
}

describe('the repository of a project on the stand (UL-314)', () => {
  it('connects, shows, changes the channel, disconnects twice and connects again', async () => {
    const at = await fixture();
    const { admin, second, member, web, prs } = at;
    onGithub[0]!.full_name = 'acme/renamed';
    expect((await connect(at, admin.id, prs.id)).status).toBe(204);
    await expect(read(at, second.id)).resolves.toEqual({
      status: 'connected',
      canManage: true,
      repository: {
        repoId: '1',
        fullName: 'acme/renamed',
        isPrivate: true,
        url: 'https://github.com/acme/renamed',
      },
      notifyChannel: { id: prs.id, name: prs.name, isArchived: false },
      visibility: 'CHANNEL',
      rules: { prOpenedToReview: true, prMergedToDone: true, reviewRequestedToReview: false },
      // The fixture's projects are made without a board.
      ruleTargets: { review: null, done: null },
    });
    await expect(read(at, member.id)).resolves.toMatchObject({
      status: 'connected',
      canManage: false,
    });
    const row = await stand.prisma.projectRepo.findUniqueOrThrow({ where: { projectId: web.id } });
    expect(row).toMatchObject({ visibility: 'CHANNEL', rules: {}, connectedById: admin.id });
    expect(Object.values(row).map(String).join()).not.toContain('ghs_');

    const other = await at.channel();
    expect((await change(at, second.id, other.id)).status).toBe(204);
    expect(await errorOf(await send('POST', at, admin.id, '/connect', {}))).toEqual([
      409,
      'github.project_already_connected',
    ]);
    expect((await read(at, admin.id)).notifyChannel?.id).toBe(other.id);

    expect((await disconnect(at, admin.id)).status).toBe(204);
    expect((await disconnect(at, admin.id)).status).toBe(204);
    expect(await errorOf(await change(at, admin.id, prs.id))).toEqual([
      404,
      'github.not_connected',
    ]);
    // The list is still there, so another choice needs no new trip to GitHub.
    expect((await read(at, admin.id)).status).toBe('choosing');
    expect((await connect(at, admin.id, prs.id, '2')).status).toBe(204);
  });

  it('refuses a second repository, and a repository of another project without naming it', async () => {
    const at = await fixture();
    const elsewhere = await fixture();
    expect((await connect(at, at.admin.id, at.prs.id)).status).toBe(204);
    expect(await errorOf(await connect(at, at.second.id, at.prs.id, '2'))).toEqual([
      409,
      'github.project_already_connected',
    ]);
    const taken = await connect(elsewhere, elsewhere.admin.id, elsewhere.prs.id);
    expect(taken.status).toBe(409);
    const body = await taken.text();
    expect(body).toContain('github.repo_already_connected');
    for (const hidden of [at.slug, at.web.id, 'WEB', at.prs.id]) expect(body).not.toContain(hidden);
  });

  it('two admins of one project at once: the later one waits and learns that it is taken', async () => {
    const at = await fixture();
    const response = await overtaken(
      async (tx) => {
        await tx.$queryRaw`
          SELECT id FROM projects WHERE id = ${at.web.id}::uuid FOR NO KEY UPDATE`;
        await tx.projectRepo.create({
          data: {
            projectId: at.web.id,
            installationId: INSTALLATION,
            repoId: 2,
            fullName: 'acme/repo-2',
            isPrivate: true,
          },
        });
      },
      () => connect(at, at.admin.id, at.prs.id, '1'),
    );
    // Without the project lock the insert would collide and blame the repository instead.
    expect(await errorOf(response)).toEqual([409, 'github.project_already_connected']);
    await expect(stand.prisma.projectRepo.count()).resolves.toBe(1);
  });

  it('one repository from two workspaces at once: the later one waits and gets 409', async () => {
    const at = await fixture();
    const elsewhere = await fixture();
    const response = await overtaken(
      (tx) =>
        tx.projectRepo.create({
          data: {
            projectId: elsewhere.web.id,
            installationId: INSTALLATION,
            repoId: 1,
            fullName: 'acme/repo-1',
            isPrivate: true,
          },
        }),
      () => connect(at, at.admin.id, at.prs.id),
    );
    expect(await errorOf(response)).toEqual([409, 'github.repo_already_connected']);
  });

  it('refuses a repository that is not in the list or not in the installation any more', async () => {
    const at = await fixture();
    onGithub = onGithub.filter(({ id }) => id !== 1);
    for (const repoId of ['1', '3']) {
      expect(await errorOf(await connect(at, at.admin.id, at.prs.id, repoId))).toEqual([
        409,
        'github.repo_not_accessible',
      ]);
    }
    await expect(stand.prisma.projectRepo.count()).resolves.toBe(0);
  });

  it('takes only an active channel of this project that the admin reads', async () => {
    const at = await fixture();
    const { admin, channel } = at;
    const api = await at.project('API');
    const members = { create: { userId: admin.id, role: 'MEMBER' as const } };
    const conversation = { projectId: null, name: null, members };
    const refused = await Promise.all([
      channel({ projectId: api.id }),
      channel({ archivedAt: new Date() }),
      channel({ type: 'PRIVATE' }),
      channel({ type: 'DM', ...conversation }),
      channel({ type: 'GROUP', ...conversation }),
    ]);
    const ids = [...refused.map(({ id }) => id), randomUUID()];
    for (const id of ids) await expectInvalidChannel(await connect(at, admin.id, id));
    await expect(stand.prisma.projectRepo.count()).resolves.toBe(0);

    const closed = await channel({ type: 'PRIVATE', members });
    expect((await connect(at, admin.id, closed.id)).status).toBe(204);
    for (const id of ids) await expectInvalidChannel(await change(at, admin.id, id));

    // The owner manages the project from outside: no channel is named or taken, a public one too.
    for (const { id } of [closed, at.prs]) {
      expect((await change(at, admin.id, id)).status).toBe(204);
      await expect(read(at, at.owner.id)).resolves.toMatchObject({
        status: 'connected',
        notifyChannel: null,
      });
      await expectInvalidChannel(await change(at, at.owner.id, id));
    }
  });

  it('a channel archived at the same moment is refused', async () => {
    const at = await fixture();
    const archive = (tx: Prisma.TransactionClient) =>
      tx.channel.update({ where: { id: at.prs.id }, data: { archivedAt: new Date() } });
    await expectInvalidChannel(await overtaken(archive, () => connect(at, at.admin.id, at.prs.id)));
    const live = await at.channel();
    expect((await connect(at, at.admin.id, live.id)).status).toBe(204);
    const next = await at.channel();
    await expectInvalidChannel(
      await overtaken(
        (tx) => tx.channel.update({ where: { id: next.id }, data: { archivedAt: new Date() } }),
        () => change(at, at.admin.id, next.id),
      ),
    );
  });

  it('a role lost at the same moment stops every write', async () => {
    const at = await fixture();
    expect((await connect(at, at.second.id, at.prs.id, '2')).status).toBe(204);
    const setRole = (role: 'ADMIN' | 'MEMBER') => (tx: Prisma.TransactionClient) =>
      tx.projectMember.updateMany({
        where: { projectId: at.web.id, userId: at.admin.id },
        data: { role },
      });
    for (const write of [
      () => connect(at, at.admin.id, at.prs.id),
      () => change(at, at.admin.id, at.prs.id),
      () => showTo(at, at.admin.id, 'PROJECT'),
      () => setRules(at, at.admin.id, { prMergedToDone: false }),
      () => disconnect(at, at.admin.id),
    ]) {
      const response = await overtaken(setRole('MEMBER'), write);
      expect(await errorOf(response)).toEqual([403, 'github.manage_forbidden']);
      await setRole('ADMIN')(stand.prisma);
    }
    const removed = await overtaken(
      (tx) => tx.workspaceMember.deleteMany({ where: { userId: at.admin.id } }),
      () => disconnect(at, at.admin.id),
    );
    expect(await errorOf(removed)).toEqual([404, 'project.not_found']);
    await expect(stand.prisma.projectRepo.findFirst()).resolves.toMatchObject({
      repoId: 2n,
      visibility: 'CHANNEL',
    });
  });

  it('starts with the readers of the channel, unless the admin opens it (UL-315)', async () => {
    const at = await fixture();
    const { admin, member } = at;
    const closed = await at.channel({
      type: 'PRIVATE',
      members: { create: { userId: admin.id, role: 'MEMBER' } },
    });
    const none = { status: 'disconnected', canManage: false };
    await expect(read(at, member.id)).resolves.toEqual(none);
    for (const [chosen, visibility] of [
      [{}, 'CHANNEL'],
      [{ visibility: 'CHANNEL' }, 'CHANNEL'],
      [{ visibility: 'PROJECT' }, 'PROJECT'],
    ] as const) {
      await offer(at.web.id, admin.id);
      const body = { repoId: '1', notifyChannelId: closed.id, ...chosen };
      expect((await send('PUT', at, admin.id, '/repository', body)).status).toBe(204);
      // No second request: the row was inserted this way.
      const seen = await read(at, member.id);
      if (visibility === 'CHANNEL') expect(seen).toEqual(none);
      else expect(seen).toMatchObject({ status: 'connected', notifyChannel: null });
      await expect(read(at, admin.id)).resolves.toMatchObject({ status: 'connected', visibility });
      expect((await disconnect(at, admin.id)).status).toBe(204);
    }
  });

  it('changes who sees it alone or with the channel, and all or nothing (UL-315)', async () => {
    const at = await fixture();
    const { admin, prs } = at;
    const stored = () =>
      stand.prisma.projectRepo.findUniqueOrThrow({ where: { projectId: at.web.id } });
    expect(await errorOf(await showTo(at, admin.id, 'CHANNEL'))).toEqual([
      404,
      'github.not_connected',
    ]);
    expect((await connect(at, admin.id, prs.id)).status).toBe(204);
    for (const visibility of ['PROJECT', 'CHANNEL'] as const) {
      expect((await showTo(at, admin.id, visibility)).status).toBe(204);
      await expect(stored()).resolves.toMatchObject({ visibility, notifyChannelId: prs.id });
    }
    const next = await at.channel();
    expect((await change(at, admin.id, next.id)).status).toBe(204);
    await expect(stored()).resolves.toMatchObject({
      visibility: 'CHANNEL',
      notifyChannelId: next.id,
    });
    const both = (notifyChannelId: string) =>
      send('PATCH', at, admin.id, '', { visibility: 'PROJECT', repoId: '1', notifyChannelId });
    await expectInvalidChannel(await both(randomUUID()));
    await expect(stored()).resolves.toMatchObject({ visibility: 'CHANNEL' });
    expect((await both(prs.id)).status).toBe(204);
    await expect(stored()).resolves.toMatchObject({
      visibility: 'PROJECT',
      notifyChannelId: prs.id,
    });
    expect((await send('PATCH', at, admin.id, '', {})).status).toBe(400);
  });

  it('a late change does not reach a repository connected since (UL-315)', async () => {
    const at = await fixture();
    expect((await connect(at, at.admin.id, at.prs.id)).status).toBe(204);
    // Another admin replaces it, and keeps the new one to the channel.
    expect((await disconnect(at, at.second.id)).status).toBe(204);
    const next = { repoId: '2', notifyChannelId: at.prs.id, visibility: 'CHANNEL' };
    expect((await send('PUT', at, at.second.id, '/repository', next)).status).toBe(204);
    const other = await at.channel();
    const late = { repoId: '1', visibility: 'PROJECT', notifyChannelId: other.id };
    expect(await errorOf(await send('PATCH', at, at.admin.id, '', late))).toEqual([
      409,
      'github.repo_changed',
    ]);
    await expect(stand.prisma.projectRepo.findFirst()).resolves.toMatchObject({
      repoId: 2n,
      visibility: 'CHANNEL',
      notifyChannelId: at.prs.id,
    });
  });

  it('a change of who sees it that a disconnect overtakes finds nothing (UL-315)', async () => {
    const at = await fixture();
    expect((await connect(at, at.admin.id, at.prs.id)).status).toBe(204);
    const response = await overtaken(
      (tx) => tx.projectRepo.deleteMany({ where: { projectId: at.web.id } }),
      () => showTo(at, at.admin.id, 'CHANNEL'),
    );
    expect(await errorOf(response)).toEqual([404, 'github.not_connected']);
  });

  it('a project member gets 403 and a workspace member outside the project 404', async () => {
    const at = await fixture();
    await offer(at.web.id, at.member.id);
    await offer(at.web.id, at.outsider.id);
    for (const [{ id }, answer] of [
      [at.member, [403, 'github.manage_forbidden']],
      [at.outsider, [404, 'project.not_found']],
    ] as const) {
      expect(await errorOf(await connect(at, id, at.prs.id))).toEqual(answer);
      expect(await errorOf(await change(at, id, at.prs.id))).toEqual(answer);
      expect(await errorOf(await showTo(at, id, 'PROJECT'))).toEqual(answer);
      expect(await errorOf(await setRules(at, id, { prMergedToDone: false }))).toEqual(answer);
      expect(await errorOf(await disconnect(at, id))).toEqual(answer);
    }
  });

  it('nobody else connects, changes or disconnects it, whatever they may do elsewhere (UL-952)', async () => {
    const at = await fixture();
    const elsewhere = await fixture();
    const { prisma } = stand;
    const { web, prs, admin, second, member, outsider, owner } = at;
    const { workspaceId, id: projectId } = web;
    // Admins of the project, until each loses something.
    const lost = await Promise.all(['left', 'gone', 'blocked'].map(person));
    const [left, gone, blocked] = lost.map(({ id }) => id) as [string, string, string];
    await prisma.workspaceMember.createMany({
      data: lost.map(({ id }) => ({ workspaceId, userId: id, role: 'MEMBER' })),
    });
    await prisma.projectMember.createMany({
      data: lost.map(({ id }) => ({ projectId, userId: id, role: 'ADMIN' })),
    });
    // The member of this project and the one outside it are both admins of the other.
    const { id: otherId } = await at.project('API');
    await prisma.projectMember.deleteMany({ where: { projectId: otherId, userId: member.id } });
    await prisma.projectMember.createMany({
      data: [member, outsider].map(({ id }) => ({
        ...{ projectId: otherId, userId: id, role: 'ADMIN' as const },
      })),
    });
    expect((await connect(at, admin.id, prs.id)).status).toBe(204);

    const attempts = [
      ['PATCH', '', { notifyChannelId: prs.id }],
      ['PATCH', '', { visibility: 'CHANNEL', repoId: '1' }],
      ['DELETE', '/repository', undefined],
      ['PUT', '/repository', { repoId: '1', notifyChannelId: prs.id }],
      ['POST', '/connect', {}],
      ['POST', '/connect/complete', { ticket: 't'.repeat(43) }],
    ] as const;
    /** The status and the code of each attempt in turn, and the bodies as they came. */
    const attempt = async (header: string) => {
      const url = `${await stand.apps[0]!.getUrl()}/api/workspaces/${at.slug}/projects/WEB/github`;
      const answers: string[] = [];
      for (const [method, path, body] of attempts) {
        const response = await fetch(`${url}${path}`, {
          method,
          headers: { authorization: header, 'content-type': 'application/json' },
          ...(body && { body: JSON.stringify(body) }),
        });
        const text = await response.text();
        expect(text).not.toContain('acme');
        const { code } = (text === '' ? {} : JSON.parse(text)) as { code?: string };
        answers.push([response.status, ...(code ? [code] : [])].join(' '));
      }
      return answers;
    };
    const header = (userId: string) => authorization(stand.apps[0]!, userId);
    const MANAGES = [
      ...['204', '204', '204', '204'],
      ...['409 github.project_already_connected', '400 github.state_invalid'],
    ];
    // Of a session from before: a blocked account gets no new one.
    const sessions = new Map<string, string>();
    for (const id of [second.id, left, gone, blocked]) {
      await offer(projectId, id);
      sessions.set(id, await header(id));
      expect(await attempt(sessions.get(id)!)).toEqual(MANAGES);
    }
    await prisma.projectMember.deleteMany({ where: { projectId, userId: left } });
    await prisma.workspaceMember.deleteMany({ where: { userId: gone } });
    await prisma.user.update({ where: { id: blocked }, data: { deactivatedAt: new Date() } });

    const stored = await prisma.projectRepo.findMany();
    const refusals: [string, string, string][] = [
      ['left the project', left, '404 project.not_found'],
      ['left the workspace', gone, '404 project.not_found'],
      ['has a blocked account', blocked, '401 auth.unauthorized'],
      ['is an admin of another project', outsider.id, '404 project.not_found'],
      ['is a member here and an admin there', member.id, '403 github.manage_forbidden'],
      ['is an admin of the same key elsewhere', elsewhere.admin.id, '404 project.not_found'],
      ['owns another workspace', elsewhere.owner.id, '404 project.not_found'],
    ];
    for (const [who, id, refusal] of refusals) {
      // Everybody has the list of repositories: only the right is missing.
      await offer(projectId, id);
      const answers = await attempt(sessions.get(id) ?? (await header(id)));
      expect([who, ...answers]).toEqual([who, ...attempts.map(() => refusal)]);
    }
    for (const { id } of [second, owner]) {
      const answers = await attempt(await impersonate(stand, id));
      expect(answers).toEqual(attempts.map(() => '403 impersonation.read_only'));
    }
    await expect(prisma.projectRepo.findMany()).resolves.toEqual(stored);
  });

  it('turns a move rule off and on, and names the column each move goes to (UL-316)', async () => {
    const at = await fixture();
    const { admin, member, web, prs } = at;
    const column = (category: 'REVIEW' | 'DONE', name: string, position: string) =>
      stand.prisma.boardColumn.create({ data: { projectId: web.id, category, name, position } });
    expect(await errorOf(await setRules(at, admin.id, { prMergedToDone: false }))).toEqual([
      404,
      'github.not_connected',
    ]);
    expect((await connect(at, admin.id, prs.id)).status).toBe(204);
    await expect(read(at, admin.id)).resolves.toMatchObject({
      rules: { prOpenedToReview: true, prMergedToDone: true, reviewRequestedToReview: false },
      ruleTargets: { review: null, done: null },
    });
    // Not in the order of their positions.
    await column('REVIEW', 'Second check', 'a2');
    await column('REVIEW', 'First check', 'a1');
    await column('DONE', 'Shipped', 'a3');
    expect((await setRules(at, admin.id, { prOpenedToReview: false })).status).toBe(204);
    await expect(read(at, admin.id)).resolves.toMatchObject({
      rules: { prOpenedToReview: false, prMergedToDone: true, reviewRequestedToReview: false },
      ruleTargets: { review: { name: 'First check' }, done: { name: 'Shipped' } },
    });
    expect((await setRules(at, admin.id, { prOpenedToReview: true })).status).toBe(204);
    expect((await read(at, admin.id)).rules?.prOpenedToReview).toBe(true);
    expect((await setRules(at, admin.id, { reviewRequestedToReview: true })).status).toBe(204);
    expect((await read(at, admin.id)).rules?.reviewRequestedToReview).toBe(true);

    // Who sees the repository but does not manage it gets no settings.
    expect((await showTo(at, admin.id, 'PROJECT')).status).toBe(204);
    const seen = await read(at, member.id);
    expect(seen.status).toBe('connected');
    expect(seen).not.toHaveProperty('rules');
    expect(seen).not.toHaveProperty('ruleTargets');
  });

  it('takes rules with the other fields, all or nothing, for the connected repository only (UL-316)', async () => {
    const at = await fixture();
    const { admin, prs } = at;
    expect((await connect(at, admin.id, prs.id)).status).toBe(204);
    const patch = (body: object) => send('PATCH', at, admin.id, '', body);
    const stored = () =>
      stand.prisma.projectRepo.findUniqueOrThrow({ where: { projectId: at.web.id } });
    const off = { prMergedToDone: false };
    const next = await at.channel();

    expect(await errorOf(await patch({ rules: off, repoId: '2', visibility: 'PROJECT' }))).toEqual([
      409,
      'github.repo_changed',
    ]);
    await expectInvalidChannel(
      await patch({ rules: off, repoId: '1', notifyChannelId: randomUUID() }),
    );
    await expect(stored()).resolves.toMatchObject({ rules: {}, visibility: 'CHANNEL' });

    const body = { rules: off, repoId: '1', visibility: 'PROJECT', notifyChannelId: next.id };
    expect((await patch(body)).status).toBe(204);
    await expect(stored()).resolves.toMatchObject({
      rules: off,
      visibility: 'PROJECT',
      notifyChannelId: next.id,
    });
  });

  it('two admins who turn different switches at once both win (UL-316)', async () => {
    const at = await fixture();
    expect((await connect(at, at.admin.id, at.prs.id)).status).toBe(204);
    // The first change, held uncommitted with the row locked, as its own transaction would.
    const response = await overtaken(
      (tx) =>
        tx.projectRepo.updateMany({
          where: { projectId: at.web.id },
          data: { rules: { prOpenedToReview: false, later: true } },
        }),
      () => setRules({ ...at, replica: 1 }, at.second.id, { prMergedToDone: false }),
    );
    expect(response.status).toBe(204);
    const row = await stand.prisma.projectRepo.findUniqueOrThrow({
      where: { projectId: at.web.id },
    });
    expect(row.rules).toEqual({ prOpenedToReview: false, prMergedToDone: false, later: true });
  });

  it('outlives its channel and the person who connected it, but not its project', async () => {
    const at = await fixture();
    const { prisma } = stand;
    const { id: userId } = at.second;
    expect((await connect(at, userId, at.prs.id)).status).toBe(204);
    await prisma.channel.delete({ where: { id: at.prs.id } });
    await prisma.projectMember.deleteMany({ where: { userId } });
    await prisma.workspaceMember.deleteMany({ where: { userId } });
    await prisma.session.deleteMany({ where: { userId } });
    await prisma.user.delete({ where: { id: userId } });
    await expect(prisma.projectRepo.findFirst()).resolves.toMatchObject({
      projectId: at.web.id,
      notifyChannelId: null,
      connectedById: null,
    });
    expect((await read(at, at.admin.id)).notifyChannel).toBeNull();
    const next = await at.channel();
    expect((await change(at, at.admin.id, next.id)).status).toBe(204);

    await expect(
      prisma.githubInstallation.delete({ where: { id: INSTALLATION } }),
    ).rejects.toThrow();
    await prisma.project.delete({ where: { id: at.web.id } });
    await expect(prisma.projectRepo.count()).resolves.toBe(0);
  });
});
