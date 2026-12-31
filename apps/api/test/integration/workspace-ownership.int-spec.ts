// Transfer of a workspace to another member (UL-877): access, one owner under races, the repeat
// after a lost answer, the journal and the event.
import { randomUUIDv7 } from 'node:crypto';
import {
  ProjectKey,
  WORKSPACE_CHANGED_EVENT,
  WorkspaceChangedEvent,
  WorkspaceSlug,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { userRoom } from '../../src/core/realtime/rooms.js';
import { type Prisma, WsRole } from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { WorkspaceRepository } from '../../src/modules/workspace/workspace.repository.js';
import { recordEvents } from './support/events.js';
import { authorization } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const owner = DEFAULT_AUTHOR_ID;
const SLUG = 'handover';

async function createUser(name: string) {
  const { id } = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${name}-${randomUUIDv7()}@users.invalid`,
      passwordHash: '!',
    },
    select: { id: true },
  });
  return id;
}

async function setup() {
  const [admin, member, outsider] = [
    await createUser('admin'),
    await createUser('member'),
    await createUser('outsider'),
  ];
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: 'Handover',
      slug: SLUG,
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
  return { workspaceId: workspace.id, admin, member, outsider };
}

/** The `Authorization` header of a session that has just proved its owner (`POST /auth/reauth`). */
async function confirmed(userId: string, at = new Date()): Promise<string> {
  const header = await authorization(stand.apps[0]!, userId);
  const { sid } = JSON.parse(
    Buffer.from(header.split('.')[1] ?? '', 'base64url').toString('utf8'),
  ) as { sid: string };
  await stand.prisma.session.update({
    where: { id: sid },
    data: { reauthenticatedAt: at, reauthMethod: 'PASSWORD' },
  });
  return header;
}

async function call(header: string | null, path: string, method = 'POST', body?: unknown, app = 0) {
  return fetch(`${await stand.apps[app]!.getUrl()}/api/workspaces/${SLUG}/members/${path}`, {
    method,
    headers: {
      ...(header ? { authorization: header } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

const transfer = (header: string | null, targetId: string, app = 0) =>
  call(header, `${targetId}/ownership`, 'POST', undefined, app);

async function roles(workspaceId: string): Promise<Record<string, WsRole>> {
  const rows = await stand.prisma.workspaceMember.findMany({ where: { workspaceId } });
  return Object.fromEntries(rows.map(({ userId, role }) => [userId, role]));
}

const owners = async (workspaceId: string) =>
  Object.entries(await roles(workspaceId)).flatMap(([id, role]) => (role === 'OWNER' ? [id] : []));

const setDeactivated = (id: string, deactivatedAt: Date | null) =>
  stand.prisma.user.update({ where: { id }, data: { deactivatedAt } });

const journal = () =>
  stand.prisma.auditLog.findMany({ where: { action: 'workspace.ownership.transfer' } });

const codeOf = async (response: Response) => ((await response.json()) as { code?: string }).code;

/**
 * Starts the requests while the memberships of the workspace are locked, waits until all of them
 * queue on a lock (they have passed the access checks on the old roles), then lets them run.
 * `beforeCommit` writes in the transaction that holds the locks: it always goes first.
 */
async function race(
  workspaceId: string,
  requests: readonly (() => Promise<Response>)[],
  beforeCommit?: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<Response[]> {
  let started: Promise<Response>[] = [];
  await stand.prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`
        SELECT 1 FROM workspace_members WHERE workspace_id = ${workspaceId}::uuid
        ORDER BY user_id FOR UPDATE`;
      await tx.$queryRaw`
        SELECT 1 FROM invites WHERE workspace_id = ${workspaceId}::uuid ORDER BY id FOR UPDATE`;
      started = requests.map((request) => request());
      await waitFor(async () => {
        const [row] = await stand.prisma.$queryRaw<[{ waiting: bigint }]>`
          SELECT count(*) AS waiting FROM pg_locks WHERE NOT granted`;
        expect(Number(row.waiting)).toBeGreaterThanOrEqual(requests.length);
      });
      await beforeCommit?.(tx);
    },
    { timeout: LOCK_HOLD_TIMEOUT_MS },
  );
  return Promise.all(started);
}

describe('POST /api/workspaces/:slug/members/:userId/ownership', () => {
  it.each(['admin', 'member'] as const)(
    'makes the %s the owner, the owner an admin',
    async (to) => {
      const world = await setup();
      const response = await transfer(await confirmed(owner), world[to].toUpperCase());

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ userId: world[to], name: to, role: 'OWNER' });
      expect(await roles(world.workspaceId)).toEqual({
        [world.admin]: 'ADMIN',
        [world.member]: 'MEMBER',
        [owner]: 'ADMIN',
        [world[to]]: 'OWNER',
      });
      expect(await journal()).toMatchObject([
        {
          actorUserId: owner,
          subjectUserId: world[to],
          targetType: 'workspace',
          targetId: world.workspaceId,
          before: { ownerId: owner },
          after: { ownerId: world[to] },
        },
      ]);
    },
  );

  it('refuses everybody else and hides the workspace from an outsider', async () => {
    const { workspaceId, admin, member, outsider } = await setup();
    const refused = async (header: string | null, targetId: string) => {
      const response = await transfer(header, targetId);
      return [response.status, await codeOf(response)];
    };

    expect((await refused(null, member))[0]).toBe(401);
    const forbidden = [403, 'workspace.transfer_forbidden'];
    expect(await refused(await confirmed(admin), member)).toEqual(forbidden);
    expect(await refused(await confirmed(admin), admin)).toEqual(forbidden);
    expect(await refused(await confirmed(member), admin)).toEqual(forbidden);
    expect(await refused(await confirmed(member), owner)).toEqual(forbidden);
    expect(await refused(await confirmed(owner), owner)).toEqual(forbidden);
    // The same answer for a member's id and for an unknown one.
    const hidden = [404, 'workspace.not_found'];
    expect(await refused(await confirmed(outsider), member)).toEqual(hidden);
    expect(await refused(await confirmed(outsider), randomUUIDv7())).toEqual(hidden);
    // An impersonation session of the owner only reads.
    expect((await refused(await impersonate(stand, owner), member))[0]).toBe(403);

    expect(await owners(workspaceId)).toEqual([owner]);
    expect(await journal()).toEqual([]);
  });

  it('refuses a stranger, an unknown id and a deactivated member with one answer', async () => {
    const { workspaceId, member, outsider } = await setup();
    await stand.prisma.user.update({ where: { id: member }, data: { deactivatedAt: new Date() } });
    const header = await confirmed(owner);

    for (const id of [outsider, randomUUIDv7(), member]) {
      const response = await transfer(header, id);
      expect([response.status, await codeOf(response)]).toEqual([
        404,
        'workspace.member_not_found',
      ]);
    }
    expect(await owners(workspaceId)).toEqual([owner]);
  });

  it('asks for a recent re-authentication', async () => {
    const { workspaceId, member } = await setup();
    const stale = new Date(Date.now() - 11 * 60 * 1000);

    for (const header of [
      await authorization(stand.apps[0]!, owner),
      await confirmed(owner, stale),
    ]) {
      const response = await transfer(header, member);
      expect([response.status, await codeOf(response)]).toEqual([403, 'auth.reauth_required']);
    }
    expect(await owners(workspaceId)).toEqual([owner]);
  });

  it('answers a repeat with the same owner and transfers once', async () => {
    const { member } = await setup();
    const header = await confirmed(owner);
    const first = await transfer(header, member);
    const second = await transfer(header, member);

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await second.json()).toEqual(await first.json());
    expect(await journal()).toHaveLength(1);
  });

  it(
    'keeps one owner when two transfers to different members run at once',
    { timeout: caseTimeout(1) },
    async () => {
      const { workspaceId, admin, member } = await setup();
      const header = await confirmed(owner);
      const responses = await race(workspaceId, [
        () => transfer(header, admin),
        () => transfer(header, member, 1),
      ]);

      expect(responses.map(({ status }) => status).sort()).toEqual([200, 403]);
      const [current, ...rest] = await owners(workspaceId);
      expect(rest).toEqual([]);
      expect(responses[0]!.status === 200 ? admin : member).toBe(current);
      expect(await journal()).toHaveLength(1);
    },
  );

  it(
    'transfers once when the same request arrives twice at once',
    { timeout: caseTimeout(1) },
    async () => {
      const { workspaceId, member } = await setup();
      const header = await confirmed(owner);
      const responses = await race(workspaceId, [
        () => transfer(header, member),
        () => transfer(header, member, 1),
      ]);

      expect(responses.map(({ status }) => status)).toEqual([200, 200]);
      expect(await owners(workspaceId)).toEqual([member]);
      expect(await journal()).toHaveLength(1);
    },
  );

  it.each([
    ['removal', (header: string, id: string) => call(header, id, 'DELETE')],
    [
      'role change',
      (header: string, id: string) => call(header, `${id}/role`, 'PATCH', { role: 'ADMIN' }),
    ],
  ])(
    'keeps one owner against a %s of the new owner',
    { timeout: caseTimeout(1) },
    async (_name, change) => {
      const { workspaceId, member } = await setup();
      const header = await confirmed(owner);
      const [transferred, changed] = await race(workspaceId, [
        () => transfer(header, member),
        () => change(header, member),
      ]);

      // Whichever goes first, the other one is refused: never both, and never no owner.
      const won = transferred!.status === 200;
      expect(await owners(workspaceId)).toEqual([won ? member : owner]);
      expect(changed!.ok).toBe(!won);
      expect([403, 404, 409]).toContain(won ? changed!.status : transferred!.status);
    },
  );

  it(
    'refuses a member whose account is deactivated meanwhile',
    { timeout: caseTimeout(1) },
    async () => {
      const { workspaceId, member } = await setup();
      const header = await confirmed(owner);
      let started: Promise<Response> | undefined;
      await stand.prisma.$transaction(
        async (tx) => {
          await tx.user.update({ where: { id: member }, data: { deactivatedAt: new Date() } });
          started = transfer(header, member);
          await waitFor(async () => {
            const [row] = await stand.prisma.$queryRaw<[{ waiting: bigint }]>`
            SELECT count(*) AS waiting FROM pg_locks WHERE NOT granted`;
            expect(Number(row.waiting)).toBeGreaterThanOrEqual(1);
          });
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      expect((await started!).status).toBe(404);
      expect(await owners(workspaceId)).toEqual([owner]);
    },
  );

  it(
    'tells both people once, on the other replica too, and nobody else',
    { timeout: caseTimeout(3) },
    async () => {
      const { admin, member } = await setup();
      const listen = async (userId: string) =>
        recordEvents(
          await stand.connect(stand.apps[1]!, userId, { as: userId }),
          WORKSPACE_CHANGED_EVENT,
          WorkspaceChangedEvent.parse,
        );
      const [former, next, third] = [
        await listen(owner),
        await listen(member),
        await listen(admin),
      ];
      const header = await confirmed(owner);
      expect((await transfer(header, member)).status).toBe(200);
      expect((await transfer(header, member)).status).toBe(200);

      // A control event after both requests: whatever they sent has arrived before it.
      const control = { workspaceSlug: 'control', kind: 'role', at: new Date().toISOString() };
      for (const id of [owner, member, admin]) {
        stand.apps[0]!.get(RealtimePublisher).publish(
          userRoom(id),
          WORKSPACE_CHANGED_EVENT,
          WorkspaceChangedEvent.parse(control),
        );
      }
      await Promise.all([former.waitForCount(2), next.waitForCount(2), third.waitForCount(1)]);
      const event = { workspaceSlug: SLUG, kind: 'role', at: expect.any(String) as string };
      expect(former.events).toEqual([event, control]);
      expect(next.events).toEqual([event, control]);
      expect(third.events).toEqual([control]);
    },
  );

  it(
    'refuses a role change and a revocation the former owner had passed the check for',
    { timeout: caseTimeout(1) },
    async () => {
      const { workspaceId, admin, member } = await setup();
      const invite = await stand.prisma.invite.create({
        data: {
          workspaceId,
          createdById: owner,
          role: WsRole.ADMIN,
          tokenHash: randomUUIDv7(),
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      });
      const header = await confirmed(owner);
      const base = await stand.apps[0]!.getUrl();
      const responses = await race(
        workspaceId,
        [
          () => call(header, `${admin}/role`, 'PATCH', { role: 'MEMBER' }),
          () =>
            fetch(`${base}/api/invites/${invite.id}/revoke`, {
              method: 'POST',
              headers: { authorization: header },
            }),
        ],
        async (tx) => {
          const setRole = (userId: string, role: WsRole) =>
            tx.workspaceMember.update({
              where: { workspaceId_userId: { workspaceId, userId } },
              data: { role },
            });
          await setRole(owner, WsRole.ADMIN);
          await setRole(member, WsRole.OWNER);
        },
      );

      expect(responses.map(({ status }) => status)).toEqual([403, 403]);
      expect(await roles(workspaceId)).toEqual({
        [owner]: 'ADMIN',
        [admin]: 'ADMIN',
        [member]: 'OWNER',
      });
      const { revokedAt } = await stand.prisma.invite.findUniqueOrThrow({
        where: { id: invite.id },
      });
      expect(revokedAt).toBeNull();
    },
  );

  it('does not let an account deactivated after the check revoke an invitation', async () => {
    const { workspaceId, admin } = await setup();
    const invite = await stand.prisma.invite.create({
      data: {
        workspaceId,
        createdById: owner,
        role: WsRole.MEMBER,
        tokenHash: randomUUIDv7(),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    const repository = stand.apps[0]!.get(WorkspaceRepository);
    const revoke = () => repository.revokeInvite(invite, admin, (role) => role !== null);

    await setDeactivated(admin, new Date());
    expect(await revoke()).toBe(false);
    const { revokedAt } = await stand.prisma.invite.findUniqueOrThrow({ where: { id: invite.id } });
    expect(revokedAt).toBeNull();
    await setDeactivated(admin, null);
    expect(await revoke()).toBe(true);
  });

  it('does not let an account deactivated after the check create an invitation', async () => {
    const { workspaceId, admin } = await setup();
    const repository = stand.apps[0]!.get(WorkspaceRepository);
    const invite = () =>
      repository.createInvite(
        {
          workspaceId,
          createdById: admin,
          role: WsRole.MEMBER,
          tokenHash: randomUUIDv7(),
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
        (role) => role !== null,
      );

    await setDeactivated(admin, new Date());
    expect(await invite()).toBe(false);
    expect(await stand.prisma.invite.count({ where: { workspaceId } })).toBe(0);
    await setDeactivated(admin, null);
    expect(await invite()).toBe(true);
  });

  it('does not let an account deactivated after the check create or join a workspace', async () => {
    const { workspaceId } = await setup();
    const { id: guest } = await stand.prisma.user.create({
      data: { name: 'guest', email: `g-${randomUUIDv7()}@users.invalid`, passwordHash: '!' },
    });
    const tokenHash = randomUUIDv7();
    await stand.prisma.invite.create({
      data: {
        workspaceId,
        createdById: owner,
        role: WsRole.MEMBER,
        tokenHash,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    await setDeactivated(guest, new Date());
    const repository = stand.apps[0]!.get(WorkspaceRepository);

    const input = { name: 'Late', slug: WorkspaceSlug.parse(`late-${tokenHash.slice(-12)}`) };
    await expect(repository.createWithOwner(input, guest)).rejects.toMatchObject({ status: 401 });
    await expect(repository.acceptInvite(tokenHash, guest)).rejects.toMatchObject({ status: 401 });

    expect(await stand.prisma.workspaceMember.count({ where: { userId: guest } })).toBe(0);
  });

  it('does not let an account deactivated after the check create a project', async () => {
    const { workspaceId, admin } = await setup();
    const repository = stand.apps[0]!.get(WorkspaceRepository);
    const input = { name: 'Web', key: ProjectKey.parse('WEB'), description: '' };
    const create = () => repository.createProjectWithAdmin(workspaceId, input, admin, () => true);

    await setDeactivated(admin, new Date());
    expect(await create()).toBeUndefined();
    expect(await stand.prisma.project.count({ where: { workspaceId } })).toBe(0);
    await setDeactivated(admin, null);
    expect(await create()).toMatchObject({ key: 'WEB' });
  });

  it('does not let an account deactivated after the check edit a project', async () => {
    const { workspaceId, admin } = await setup();
    const { id } = await stand.prisma.project.create({
      data: { workspaceId, name: 'Web', key: 'WEB' },
      select: { id: true },
    });
    const repository = stand.apps[0]!.get(WorkspaceRepository);
    const input = { name: 'Renamed', description: '' };
    const update = () => repository.updateProject(workspaceId, id, admin, input, () => true);
    const name = async () => (await stand.prisma.project.findUniqueOrThrow({ where: { id } })).name;

    await setDeactivated(admin, new Date());
    expect(await update()).toBeUndefined();
    expect(await name()).toBe('Web');
    await setDeactivated(admin, null);
    expect(await update()).toMatchObject({ name: 'Renamed' });
  });

  it('gives the new owner the rights of an owner and takes them from the former one', async () => {
    const { admin, member } = await setup();
    const [former, next] = [await confirmed(owner), await confirmed(member)];
    expect((await transfer(former, member)).status).toBe(200);

    const demote = { role: 'MEMBER' };
    expect((await call(former, `${admin}/role`, 'PATCH', demote)).status).toBe(403);
    expect((await call(former, member, 'DELETE')).status).toBe(403);
    expect((await call(next, `${admin}/role`, 'PATCH', demote)).status).toBe(200);
    // Only the new owner gives it back.
    expect((await transfer(former, owner)).status).toBe(403);
    expect((await transfer(next, owner)).status).toBe(200);
  });
});
