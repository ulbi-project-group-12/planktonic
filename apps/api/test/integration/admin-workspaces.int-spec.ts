// The admin workspaces list and card on a real app and database (UL-564): for a platform admin
// in Admin Mode only, with no message text and no channel or project name in any answer, and one
// journal record for each card and list page read.
import { randomUUID } from 'node:crypto';
import {
  AdminWorkspaceDetailsResponseSchema,
  type AdminWorkspacesResponse,
  AdminWorkspacesResponseSchema,
} from '@app/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditRepository } from '../../src/core/audit/audit.repository.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { PlatformRole } from '../../src/generated/prisma/client.js';
import { authorization, openAdminMode } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const app = () => stand.apps[0]!;

// The stand's reset empties system_settings; the impersonation test reads the switch from it.
beforeEach(async () => {
  await app().get(SettingsService).reload();
});

const DAY_MS = 24 * 60 * 60 * 1000;
const UNKNOWN_ID = '01936b2e-0000-7000-8000-00000000dead';
const HIDDEN = {
  message: 'zq-message-text-marker',
  channel: 'zq-private-channel-marker',
  channelDescription: 'zq-channel-description-marker',
  project: 'zq-project-name-marker',
  projectDescription: 'zq-project-description-marker',
  file: 'zq-file-name-marker',
} as const;

async function call(method: string, path: string, auth: string | null, body?: unknown) {
  const response = await fetch(`${await app().getUrl()}/api${path}`, {
    method,
    headers: {
      ...(auth ? { authorization: auth } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    cacheControl: response.headers.get('cache-control'),
    text,
    body: (text ? JSON.parse(text) : null) as Record<string, unknown>,
  };
}

function createUser(name: string, extra: Record<string, unknown> = {}) {
  return stand.prisma.user.create({
    data: {
      name,
      email: `${name.toLowerCase()}-${randomUUID()}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: new Date(),
      ...extra,
    },
    select: { id: true, name: true, email: true },
  });
}

async function admin() {
  const user = await createUser('Support', {
    totpEnabledAt: new Date(),
    platformRole: PlatformRole.PLATFORM_ADMIN,
  });
  const header = await authorization(app(), user.id);
  const sessionId = await openAdminMode(stand.prisma, header);
  return { id: user.id, header, sessionId };
}

interface Seed {
  slug?: string;
  owners?: string[];
  members?: string[];
  projects?: number;
  /** Sizes of READY files, uploaded by the first owner. */
  files?: number[];
}

/** A workspace with its members, projects and files, all carrying the hidden markers. */
async function workspace(name: string, seed: Seed = {}) {
  const owners = seed.owners ?? [(await createUser('Owner')).id];
  const created = await stand.prisma.workspace.create({
    data: {
      name,
      slug: seed.slug ?? `ws-${randomUUID().slice(0, 8)}`,
      members: {
        create: [
          ...owners.map((userId) => ({ userId, role: 'OWNER' as const })),
          ...(seed.members ?? []).map((userId) => ({ userId, role: 'MEMBER' as const })),
        ],
      },
      projects: {
        create: Array.from({ length: seed.projects ?? 0 }, (_, index) => ({
          key: `P${String(index)}X`,
          name: `${HIDDEN.project}-${String(index)}`,
          description: HIDDEN.projectDescription,
        })),
      },
    },
    select: { id: true, name: true, slug: true },
  });
  const channel = await stand.prisma.channel.create({
    data: {
      type: 'PRIVATE',
      name: HIDDEN.channel,
      description: HIDDEN.channelDescription,
      createdById: owners[0]!,
      workspaceId: created.id,
      lastSeq: 1n,
      messages: {
        create: {
          authorId: owners[0]!,
          seq: 1n,
          clientMsgId: randomUUID(),
          body: HIDDEN.message,
          bodyText: HIDDEN.message,
        },
      },
    },
    select: { id: true },
  });
  for (const size of seed.files ?? []) await file(created.id, channel.id, owners[0]!, size);
  return { ...created, channelId: channel.id };
}

/** A READY file uploaded for a task of the workspace's first project, not for a channel. */
async function taskFile(workspaceId: string, uploaderId: string, size: number) {
  const project = await stand.prisma.project.findFirstOrThrow({
    where: { workspaceId },
    orderBy: { id: 'asc' },
  });
  const column = await stand.prisma.boardColumn.create({
    data: { projectId: project.id, name: 'Todo', category: 'TODO', position: 'a0' },
  });
  const task = await stand.prisma.task.create({
    data: {
      projectId: project.id,
      number: 1,
      title: 'Task',
      authorId: uploaderId,
      columnId: column.id,
      position: 'a0',
    },
  });
  await stand.prisma.file.create({
    data: {
      workspaceId,
      taskId: task.id,
      uploaderId,
      storageKey: randomUUID(),
      name: HIDDEN.file,
      size,
      mime: 'text/plain',
      status: 'READY',
    },
  });
}

function file(
  workspaceId: string,
  channelId: string,
  uploaderId: string,
  size: number,
  status: 'READY' | 'PENDING' = 'READY',
) {
  return stand.prisma.file.create({
    data: {
      workspaceId,
      channelId,
      uploaderId,
      storageKey: randomUUID(),
      name: HIDDEN.file,
      size,
      mime: 'text/plain',
      status,
    },
  });
}

const records = (action: 'admin.workspace.list' | 'admin.workspace.view') =>
  stand.prisma.auditLog.findMany({ where: { action }, orderBy: { id: 'asc' } });

async function list(auth: string, query = ''): Promise<AdminWorkspacesResponse> {
  const response = await call('GET', `/admin/workspaces${query}`, auth);
  expect(response.status, response.text).toBe(200);
  return AdminWorkspacesResponseSchema.strict().parse(response.body);
}

const names = (page: AdminWorkspacesResponse) => page.items.map((item) => item.name);

const paths = (id: string) => ['/admin/workspaces', `/admin/workspaces/${id}`];

describe('no message text and no channel or project name in any answer', () => {
  it('gives counts only', async () => {
    const support = await admin();
    const seeded = await workspace('Acme', { projects: 2, files: [10] });

    for (const path of paths(seeded.id)) {
      const response = await call('GET', path, support.header);
      expect(response.status, path).toBe(200);
      for (const marker of Object.values(HIDDEN)) {
        expect(response.text, path).not.toContain(marker);
      }
      expect(response.cacheControl, path).toBe('no-store');
    }
    // The journal of these reads has none of them either.
    const journal = JSON.stringify(await stand.prisma.auditLog.findMany());
    for (const marker of Object.values(HIDDEN)) expect(journal).not.toContain(marker);
  });
});

describe('access', () => {
  it('answers 404 to an ordinary user, an owner included, like a route that does not exist', async () => {
    const user = await createUser('Ordinary', { totpEnabledAt: new Date() });
    const header = await authorization(app(), user.id);
    await openAdminMode(stand.prisma, header);
    const own = await workspace('Own', { owners: [user.id] });

    const missing = await call('GET', '/admin/no-such-route', header);
    for (const path of [...paths(own.id), '/admin/workspaces?q=a', '/admin/workspaces/nope']) {
      const response = await call('GET', path, header);
      expect(response.status, path).toBe(404);
      expect(response.body, path).toEqual({ ...missing.body, message: `Cannot GET /api${path}` });
    }
    expect(await records('admin.workspace.list')).toHaveLength(0);
    expect(await records('admin.workspace.view')).toHaveLength(0);
  });

  it('answers 401 without a token, and needs 2FA and an open Admin Mode from an admin', async () => {
    const support = await admin();
    const seeded = await workspace('Acme');
    for (const path of paths(seeded.id)) {
      expect((await call('GET', path, null)).status, path).toBe(401);
    }

    await stand.prisma.session.update({
      where: { id: support.sessionId },
      data: { adminModeUntil: new Date(Date.now() - 1) },
    });
    for (const path of paths(seeded.id)) {
      const response = await call('GET', path, support.header);
      expect(response.body.code, path).toBe('platform.admin_mode_required');
      expect(response.status, path).toBe(403);
    }

    await openAdminMode(stand.prisma, support.header);
    await stand.prisma.user.update({ where: { id: support.id }, data: { totpEnabledAt: null } });
    for (const path of paths(seeded.id)) {
      const response = await call('GET', path, support.header);
      expect(response.body.code, path).toBe('platform.two_factor_required');
    }
    expect(await records('admin.workspace.list')).toHaveLength(0);
    expect(await records('admin.workspace.view')).toHaveLength(0);
  });

  it('refuses an impersonation session', async () => {
    const support = await admin();
    const user = await createUser('Target');
    const seeded = await workspace('Acme', { owners: [user.id] });
    const started = await call('POST', '/admin/impersonations', support.header, {
      userId: user.id,
      reason: 'cannot see the board',
      ticketRef: 'SUP-1',
    });
    const exchanged = await call('POST', '/auth/impersonation/exchange', null, {
      handoff: started.body.handoff as string,
    });
    expect(exchanged.status, exchanged.text).toBe(200);
    const header = `Bearer ${exchanged.body.accessToken as string}`;

    for (const path of paths(seeded.id)) {
      const response = await call('GET', path, header);
      expect(response.body.code, path).toBe('impersonation.forbidden');
      expect(response.status, path).toBe(403);
    }
    expect(await records('admin.workspace.view')).toHaveLength(0);
  });
});

describe('GET /admin/workspaces', () => {
  it('counts members, projects and the bytes of ready files of each workspace apart', async () => {
    const support = await admin();
    const member = await createUser('Member');
    // The workspace's own member list hides a deactivated account; this count does not.
    const gone = await createUser('Gone', { deactivatedAt: new Date() });
    const big = await workspace('Big', {
      members: [member.id, gone.id],
      projects: 2,
      files: [1000, 234],
    });
    await taskFile(big.id, member.id, 6);
    await workspace('Small', { files: [5] });
    await workspace('Empty');
    await file(big.id, big.channelId, member.id, 9999, 'PENDING');

    const rows = (page: AdminWorkspacesResponse) =>
      page.items.map((item) => [
        item.name,
        item.memberCount,
        item.projectCount,
        item.fileBytes,
        item.state,
      ]);
    const expected = [
      ['Big', 3, 2, '1240', 'active'],
      ['Empty', 1, 0, '0', 'active'],
      ['Small', 1, 0, '5', 'active'],
    ];
    const page = await list(support.header, '?sort=name');

    expect(rows(page)).toEqual(expected);
    // Sorting by storage sums the sizes another way: the numbers are the same.
    expect(rows(await list(support.header, '?sort=storage'))).toEqual([
      expected[0],
      expected[2],
      expected[1],
    ]);
    const card = await call('GET', `/admin/workspaces/${big.id}`, support.header);
    expect(card.body.fileBytes).toBe('1240');
    expect(page.nextCursor).toBeNull();
  });

  it('searches name and slug in any case, taking % and _ literally', async () => {
    const support = await admin();
    await workspace('Percent a%b');
    await workspace('Under a_b');
    await workspace('Plain axb', { slug: 'zebra-team' });
    await workspace('Жёлтый Дом');

    const search = async (q: string) =>
      names(await list(support.header, `?sort=name&q=${encodeURIComponent(q)}`));

    expect(await search('A%B')).toEqual(['Percent a%b']);
    expect(await search('a_b')).toEqual(['Under a_b']);
    expect(await search('ZEBRA-')).toEqual(['Plain axb']);
    expect(await search('жЁЛТЫЙ д')).toEqual(['Жёлтый Дом']);
    expect(await search('%%')).toEqual([]);
    expect(await search("' OR 1=1 --")).toEqual([]);
    expect((await call('GET', '/admin/workspaces?q=a', support.header)).status).toBe(400);
  });

  it('filters by the creation period', async () => {
    const support = await admin();
    const old = await workspace('Old');
    await workspace('New');
    await stand.prisma.workspace.update({
      where: { id: old.id },
      data: { createdAt: new Date(Date.now() - 10 * DAY_MS) },
    });
    const border = encodeURIComponent(new Date(Date.now() - DAY_MS).toISOString());

    expect(names(await list(support.header, `?createdTo=${border}`))).toEqual(['Old']);
    expect(names(await list(support.header, `?createdFrom=${border}`))).toEqual(['New']);
  });

  it('sorts, and pages by cursor without losing or repeating a workspace', async () => {
    const support = await admin();
    const two = [(await createUser('One')).id, (await createUser('Two')).id];
    await workspace('bravo', { files: [50] });
    await workspace('Alpha', { members: two, files: [1] });
    // The same name, size and member count: the id breaks every tie.
    await workspace('charlie');
    await workspace('charlie');
    await workspace('delta', { members: [two[0]!], files: [20, 20] });

    const orders = {
      newest: ['delta', 'charlie', 'charlie', 'Alpha', 'bravo'],
      name: ['Alpha', 'bravo', 'charlie', 'charlie', 'delta'],
      members: ['Alpha', 'delta', 'charlie', 'charlie', 'bravo'],
      storage: ['bravo', 'delta', 'Alpha', 'charlie', 'charlie'],
    };
    for (const [sort, expected] of Object.entries(orders)) {
      const all = await list(support.header, `?sort=${sort}`);
      expect(names(all), sort).toEqual(expected);

      const paged: string[] = [];
      let cursor: string | null = null;
      do {
        const page: AdminWorkspacesResponse = await list(
          support.header,
          `?sort=${sort}&limit=2${cursor === null ? '' : `&cursor=${cursor}`}`,
        );
        paged.push(...page.items.map((item) => item.id));
        cursor = page.nextCursor;
      } while (cursor !== null);
      expect(paged, sort).toEqual(all.items.map((item) => item.id));
    }
  });

  it('does not repeat or skip the others when the cursor row changes between pages', async () => {
    const support = await admin();
    const extra: string[] = [];
    for (const name of ['One', 'Two', 'Three', 'Four']) extra.push((await createUser(name)).id);
    const sized = (name: string, members: number, size: number) =>
      workspace(name, { members: extra.slice(0, members), files: [size] });
    await sized('a', 4, 400);
    const b = await sized('b', 3, 300);
    await sized('c', 2, 200);
    await sized('d', 1, 100);

    for (const sort of ['name', 'members', 'storage']) {
      const first = await list(support.header, `?sort=${sort}&limit=2`);
      expect(names(first), sort).toEqual(['a', 'b']);
      // The last row shown moves to the other end of each order.
      await stand.prisma.workspace.update({ where: { id: b.id }, data: { name: 'z' } });
      await stand.prisma.workspaceMember.deleteMany({
        where: { workspaceId: b.id, role: 'MEMBER' },
      });
      await stand.prisma.file.updateMany({ where: { workspaceId: b.id }, data: { size: 1 } });

      const second = await list(
        support.header,
        `?sort=${sort}&limit=2&cursor=${first.nextCursor!}`,
      );

      expect(names(second).slice(0, 2), sort).toEqual(['c', 'd']);

      await stand.prisma.workspace.update({ where: { id: b.id }, data: { name: 'b' } });
      await stand.prisma.workspaceMember.createMany({
        data: extra.slice(0, 3).map((userId) => ({ workspaceId: b.id, userId, role: 'MEMBER' })),
      });
      await stand.prisma.file.updateMany({ where: { workspaceId: b.id }, data: { size: 300 } });
    }
  });

  it('reads on after the cursor row is deleted, and hides the name in the cursor', async () => {
    const support = await admin();
    const gone = await workspace('alpha-secret-name');
    await workspace('bravo');
    await workspace('charlie');
    const first = await list(support.header, '?sort=name&limit=1');
    const cursor = first.nextCursor!;
    expect(Buffer.from(cursor, 'base64url').toString('latin1')).not.toContain('alpha-secret-name');

    await stand.prisma.message.deleteMany({ where: { channelId: gone.channelId } });
    await stand.prisma.channel.delete({ where: { id: gone.channelId } });
    await stand.prisma.workspaceMember.deleteMany({ where: { workspaceId: gone.id } });
    await stand.prisma.workspace.delete({ where: { id: gone.id } });
    const second = await list(support.header, `?sort=name&limit=5&cursor=${cursor}`);

    expect(names(second)).toEqual(['bravo', 'charlie']);
    expect(second.nextCursor).toBeNull();
  });

  it('refuses a broken cursor and one of another sort, journaling nothing', async () => {
    const support = await admin();
    await workspace('One');
    await workspace('Two');
    const { nextCursor } = await list(support.header, '?sort=name&limit=1');

    for (const query of [
      `?cursor=${UNKNOWN_ID}`,
      '?cursor=bm90LWpzb24',
      `?sort=members&cursor=${nextCursor!}`,
    ]) {
      const response = await call('GET', `/admin/workspaces${query}`, support.header);

      expect(response.status, query).toBe(400);
      expect(response.body, query).toMatchObject({
        code: 'validation.failed',
        issues: [{ path: 'cursor' }],
      });
    }
    expect(await records('admin.workspace.list')).toHaveLength(1);
  });

  it('journals each answered page with its ids, without the search text', async () => {
    const support = await admin();
    const seeded = await workspace('Findable Name');

    await list(support.header, '?q=findable');
    await list(support.header, '?q=nobody-at-all&sort=name');

    const journal = await records('admin.workspace.list');
    expect(journal.map((record) => record.meta)).toEqual([
      { workspaceIds: [seeded.id], searched: true, filters: {}, sort: 'newest', limit: 50 },
      { workspaceIds: [], searched: true, filters: {}, sort: 'name', limit: 50 },
    ]);
    expect(journal[0]).toMatchObject({
      actorKind: 'USER',
      actorUserId: support.id,
      sessionId: support.sessionId,
    });
    expect(JSON.stringify(journal)).not.toMatch(/findable|nobody-at-all/i);
  });
});

describe('GET /admin/workspaces/:workspaceId', () => {
  it('shows the card with its owners and journals every read', async () => {
    const support = await admin();
    const first = await createUser('First');
    const second = await createUser('Second');
    const member = await createUser('Member');
    const seeded = await workspace('Acme', {
      owners: [first.id, second.id],
      members: [member.id],
      projects: 1,
      files: [7],
    });
    await workspace('Other', { files: [100] });

    const response = await call('GET', `/admin/workspaces/${seeded.id}`, support.header);
    await call('GET', `/admin/workspaces/${seeded.id}`, support.header);

    expect(response.status, response.text).toBe(200);
    expect(AdminWorkspaceDetailsResponseSchema.strict().parse(response.body)).toEqual({
      id: seeded.id,
      name: 'Acme',
      slug: seeded.slug,
      createdAt: expect.any(String) as string,
      state: 'active',
      memberCount: 3,
      projectCount: 1,
      fileBytes: '7',
      owners: [first, second].map((user) => ({ ...user, deactivatedAt: null })),
    });
    expect(response.text).not.toContain(member.email);
    const journal = await records('admin.workspace.view');
    expect(journal).toHaveLength(2);
    expect(journal[0]).toMatchObject({
      actorUserId: support.id,
      sessionId: support.sessionId,
      targetType: 'workspace',
      targetId: seeded.id,
      meta: { ownerIds: [first.id, second.id] },
    });
  });

  it('answers 404 for an unknown workspace and 400 for a bad id, journaling nothing', async () => {
    const support = await admin();

    const unknown = await call('GET', `/admin/workspaces/${UNKNOWN_ID}`, support.header);

    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('admin.workspace_not_found');
    expect((await call('GET', '/admin/workspaces/nope', support.header)).status).toBe(400);
    expect(await records('admin.workspace.view')).toHaveLength(0);
  });

  it('gives out nothing when the record cannot be written', async () => {
    const support = await admin();
    const seeded = await workspace('Acme');
    for (const path of paths(seeded.id)) {
      const spy = vi
        .spyOn(app().get(AuditRepository), 'insert')
        .mockRejectedValueOnce(new Error('audit write failed'));
      try {
        const response = await call('GET', path, support.header);

        expect(response.status, path).toBe(500);
        expect(response.text, path).not.toContain('Acme');
      } finally {
        spy.mockRestore();
      }
    }
  });
});
