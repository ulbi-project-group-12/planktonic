// A platform admin hands over a workspace whose owner is blocked (UL-1097): the guards, one owner
// under races, and an owner who is unblocked at the same moment keeps the workspace.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import { WORKSPACE_CHANGED_EVENT } from '@app/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { PlatformRole, type Prisma, WsRole } from '../../src/generated/prisma/client.js';
import { authorization, openAdminMode } from './support/http.js';
import { waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'] });
const app = () => stand.apps[0]!;
const REASON = 'The only owner is blocked';

beforeEach(() => app().get(SettingsService).reload());
afterEach(() => {
  vi.restoreAllMocks();
});

async function call(method: string, path: string, header: string | null, body?: unknown) {
  const response = await fetch(`${await app().getUrl()}/api${path}`, {
    method,
    headers: {
      ...(header ? { authorization: header } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const parsed = (text ? JSON.parse(text) : {}) as Record<string, unknown> & { code?: string };
  return { status: response.status, code: parsed.code, body: parsed };
}
type Answer = Awaited<ReturnType<typeof call>>;

async function createUser(name: string, extra: Record<string, unknown> = {}): Promise<string> {
  const { id } = await stand.prisma.user.create({
    data: {
      name,
      email: `${name}-${randomUUID()}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: new Date(),
      ...extra,
    },
    select: { id: true },
  });
  return id;
}

/** A platform admin in Admin Mode. */
async function support() {
  const id = await createUser('support', {
    totpEnabledAt: new Date(),
    platformRole: PlatformRole.PLATFORM_ADMIN,
  });
  const header = await authorization(app(), id);
  await openAdminMode(stand.prisma, header);
  return { id, header };
}

/** A workspace whose owner is blocked, unless a test opens the account again. */
async function setup() {
  const [owner, admin, member, outsider] = [
    await createUser('owner', { deactivatedAt: new Date() }),
    await createUser('admin'),
    await createUser('member'),
    await createUser('outsider'),
  ];
  const slug = `ws-${randomUUID().slice(0, 8)}`;
  const { id: workspaceId } = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: [
          { userId: owner, role: WsRole.OWNER },
          { userId: admin, role: WsRole.ADMIN },
          { userId: member, role: WsRole.MEMBER },
        ],
      },
    },
    select: { id: true },
  });
  return { workspaceId, slug, owner, admin, member, outsider };
}

const handOver = (header: string | null, workspaceId: string, userId: string, reason = REASON) =>
  call('POST', `/admin/workspaces/${workspaceId}/ownership`, header, { userId, reason });

const setBlocked = (
  id: string,
  blocked: boolean,
  client: Prisma.TransactionClient = stand.prisma,
) => client.user.update({ where: { id }, data: { deactivatedAt: blocked ? new Date() : null } });

async function roles(workspaceId: string): Promise<Record<string, WsRole>> {
  const rows = await stand.prisma.workspaceMember.findMany({ where: { workspaceId } });
  return Object.fromEntries(rows.map(({ userId, role }) => [userId, role]));
}

const journal = () =>
  stand.prisma.auditLog.findMany({ where: { action: 'admin.workspace.ownership_transfer' } });

/**
 * Holds the rows `lock` takes, starts the requests one after another, each once the one before
 * waits, then runs `beforeCommit` and lets them go on in that order.
 */
async function behind(
  lock: (tx: Prisma.TransactionClient) => Promise<unknown>,
  requests: readonly (() => Promise<Answer>)[],
  beforeCommit?: (tx: Prisma.TransactionClient) => Promise<unknown>,
): Promise<Answer[]> {
  const started: Promise<Answer>[] = [];
  try {
    await stand.prisma.$transaction(
      async (tx) => {
        const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await lock(tx);
        for (const request of requests) {
          started.push(request());
          await waitFor(async () => {
            expect(await waitingOn(stand.prisma, holder!.pid)).not.toBeNull();
            const [row] = await stand.prisma.$queryRaw<[{ waiting: bigint }]>`
              SELECT count(*) AS waiting FROM pg_stat_activity
              WHERE cardinality(pg_blocking_pids(pid)) > 0`;
            expect(Number(row.waiting)).toBeGreaterThanOrEqual(started.length);
          });
        }
        await beforeCommit?.(tx);
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );
    return await Promise.all(started);
  } finally {
    await Promise.allSettled(started);
  }
}

const lockUser = (id: string) => (tx: Prisma.TransactionClient) =>
  tx.$queryRaw`SELECT 1 AS locked FROM users WHERE id = ${id}::uuid FOR NO KEY UPDATE`;

const lockMembers = (workspaceId: string) => (tx: Prisma.TransactionClient) =>
  tx.$queryRaw`
    SELECT 1 AS locked FROM workspace_members WHERE workspace_id = ${workspaceId}::uuid
    ORDER BY user_id FOR UPDATE`;

describe('POST /api/admin/workspaces/:workspaceId/ownership', () => {
  it.each(['admin', 'member'] as const)(
    'makes the %s the owner and the blocked owner an admin, journaled and announced once',
    async (to) => {
      const world = await setup();
      const { id: adminId, header } = await support();
      const publish = vi.spyOn(app().get(RealtimePublisher), 'publish');

      const answer = await handOver(header, world.workspaceId, world[to].toUpperCase());
      // The answer was lost, so the admin asks again.
      const repeat = await handOver(header, world.workspaceId, world[to]);

      expect(answer).toMatchObject({
        status: 200,
        body: { userId: world[to], name: to, role: 'OWNER' },
      });
      expect(repeat).toEqual(answer);
      expect(await roles(world.workspaceId)).toEqual({
        [world.admin]: 'ADMIN',
        [world.member]: 'MEMBER',
        [world.owner]: 'ADMIN',
        [world[to]]: 'OWNER',
      });
      const records = await journal();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        actorUserId: adminId,
        targetType: 'workspace',
        targetId: world.workspaceId,
        subjectUserId: world[to],
        reason: REASON,
        before: { ownerId: world.owner },
        after: { ownerId: world[to] },
      });
      const told = publish.mock.calls.filter(([, event]) => event === WORKSPACE_CHANGED_EVENT);
      expect(told.map(([room]) => room)).toEqual([`user:${world.owner}`, `user:${world[to]}`]);
      expect(told[0]![2]).toMatchObject({ workspaceSlug: world.slug, kind: 'role' });
    },
  );

  it('gives the new owner the rights of one, and the former owner no way back after an unban', async () => {
    const { workspaceId, slug, owner, admin, member } = await setup();
    const { header } = await support();
    expect((await handOver(header, workspaceId, member)).status).toBe(200);

    await setBlocked(owner, false);
    const former = await authorization(app(), owner);
    expect((await call('GET', `/workspaces/${slug}`, former)).body).toMatchObject({
      role: 'ADMIN',
    });
    expect(await call('DELETE', `/workspaces/${slug}/members/${admin}`, former)).toMatchObject({
      status: 403,
    });
    await setBlocked(owner, true);
    const next = await authorization(app(), member);
    expect((await call('DELETE', `/workspaces/${slug}/members/${owner}`, next)).status).toBe(204);
    expect(await roles(workspaceId)).toEqual({ [admin]: 'ADMIN', [member]: 'OWNER' });
  });

  it('refuses an owner who is not blocked, and a new owner who is not an active member', async () => {
    const { workspaceId, owner, admin, member, outsider } = await setup();
    const { id: adminId, header } = await support();
    await setBlocked(admin, true);
    const before = await roles(workspaceId);

    for (const target of [outsider, admin, owner, adminId, randomUUIDv7()]) {
      expect(await handOver(header, workspaceId, target)).toMatchObject({
        status: 404,
        code: 'workspace.member_not_found',
      });
    }
    expect(await handOver(header, randomUUIDv7(), member)).toMatchObject({
      status: 404,
      code: 'admin.workspace_not_found',
    });
    expect((await handOver(header, workspaceId, member, '  ')).status).toBe(400);
    await setBlocked(owner, false);
    expect(await handOver(header, workspaceId, member)).toMatchObject({
      status: 409,
      code: 'admin.workspace_owner_active',
    });

    expect(await roles(workspaceId)).toEqual(before);
    expect(await journal()).toEqual([]);
  });

  it('is for a platform admin in Admin Mode only; an admin of the workspace gains nothing', async () => {
    const { workspaceId, slug, owner, admin, member } = await setup();
    const { id: adminId } = await support();
    const before = await roles(workspaceId);
    const inside = await authorization(app(), admin);

    expect((await handOver(null, workspaceId, member)).status).toBe(401);
    expect((await handOver(inside, workspaceId, admin)).status).toBe(404);
    expect(await handOver(await authorization(app(), adminId), workspaceId, member)).toMatchObject({
      status: 403,
      code: 'platform.admin_mode_required',
    });
    const ways = [
      call('POST', `/workspaces/${slug}/members/${admin}/ownership`, inside),
      call('POST', `/workspaces/${slug}/members/${member}/ownership`, inside),
      call('PATCH', `/workspaces/${slug}/members/${member}/role`, inside, { role: 'ADMIN' }),
    ];
    for (const { status } of await Promise.all(ways)) expect(status).toBe(403);
    // As for somebody who left: the lists do not show a blocked owner.
    expect(await call('DELETE', `/workspaces/${slug}/members/${owner}`, inside)).toMatchObject({
      status: 404,
      code: 'workspace.member_not_found',
    });

    expect(await roles(workspaceId)).toEqual(before);
    expect(await journal()).toEqual([]);
  });
});

describe('a transfer that meets another change', () => {
  it(
    'leaves the workspace to an owner unblocked while it waited',
    { timeout: caseTimeout(1) },
    async () => {
      const { workspaceId, owner, member } = await setup();
      const { header } = await support();
      const before = await roles(workspaceId);

      const [answer] = await behind(
        lockUser(owner),
        [() => handOver(header, workspaceId, member)],
        (tx) => setBlocked(owner, false, tx),
      );

      expect(answer).toMatchObject({ status: 409, code: 'admin.workspace_owner_active' });
      expect(await roles(workspaceId)).toEqual(before);
      expect(await journal()).toEqual([]);
    },
  );

  it('commits before an unban that came second', { timeout: caseTimeout(1) }, async () => {
    const { workspaceId, owner, member } = await setup();
    const [first, second] = [await support(), await support()];

    const answers = await behind(lockMembers(workspaceId), [
      () => handOver(first.header, workspaceId, member),
      () => call('POST', `/admin/users/${owner}/unban`, second.header, { reason: 'Appeal' }),
    ]);

    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
    expect(await roles(workspaceId)).toMatchObject({ [owner]: 'ADMIN', [member]: 'OWNER' });
  });

  it.each([
    { name: 'different members', same: false, statuses: [200, 409] },
    { name: 'the same member', same: true, statuses: [200, 200] },
  ])(
    'keeps one owner when two admins choose $name',
    { timeout: caseTimeout(1) },
    async ({ same, statuses }) => {
      const { workspaceId, admin, member } = await setup();
      const [first, second] = [await support(), await support()];

      const answers = await behind(lockMembers(workspaceId), [
        () => handOver(first.header, workspaceId, member),
        () => handOver(second.header, workspaceId, same ? member : admin),
      ]);

      expect(answers.map(({ status }) => status).sort()).toEqual(statuses);
      const owners = Object.values(await roles(workspaceId)).filter((role) => role === 'OWNER');
      expect(owners).toHaveLength(1);
      expect(await journal()).toHaveLength(1);
    },
  );

  it.each(['leaves', 'is blocked'] as const)(
    'refuses a new owner who %s meanwhile',
    { timeout: caseTimeout(1) },
    async (change) => {
      const { workspaceId, owner, member } = await setup();
      const { header } = await support();

      const [answer] = await behind(
        change === 'leaves' ? lockMembers(workspaceId) : lockUser(member),
        [() => handOver(header, workspaceId, member)],
        (tx) =>
          change === 'leaves'
            ? tx.workspaceMember.deleteMany({ where: { workspaceId, userId: member } })
            : setBlocked(member, true, tx),
      );

      expect(answer).toMatchObject({ status: 404, code: 'workspace.member_not_found' });
      expect(await roles(workspaceId)).toMatchObject({ [owner]: 'OWNER' });
      expect(await journal()).toEqual([]);
    },
  );

  it(
    'refuses the removal of a member who became the owner first',
    { timeout: caseTimeout(1) },
    async () => {
      const { workspaceId, slug, admin, member } = await setup();
      const { header } = await support();
      const inside = await authorization(app(), admin);

      const [transferred, removed] = await behind(lockMembers(workspaceId), [
        () => handOver(header, workspaceId, member),
        () => call('DELETE', `/workspaces/${slug}/members/${member}`, inside),
      ]);

      // Either order is right; what may not happen is a removed owner.
      const won = transferred!.status === 200;
      expect(won ? removed!.status : transferred!.status).toBe(won ? 409 : 404);
      const owners = Object.values(await roles(workspaceId)).filter((role) => role === 'OWNER');
      expect(owners).toHaveLength(1);
    },
  );

  it(
    'refuses an admin who lost the role while the request waited',
    { timeout: caseTimeout(1) },
    async () => {
      const { workspaceId, owner, member } = await setup();
      const { id, header } = await support();

      const [answer] = await behind(
        lockUser(id),
        [() => handOver(header, workspaceId, member)],
        (tx) => tx.user.update({ where: { id }, data: { platformRole: null } }),
      );

      expect(answer!.status).toBe(404);
      expect(await roles(workspaceId)).toMatchObject({ [owner]: 'OWNER' });
      expect(await journal()).toEqual([]);
    },
  );
});
