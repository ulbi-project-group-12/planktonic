import { createHash, randomUUIDv7 } from 'node:crypto';
import {
  CreateInviteResponseSchema,
  InviteGoneResponseSchema,
  ListInvitesResponseSchema,
  WorkspaceResponseSchema,
} from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import { WsRole } from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { WorkspaceRepository } from '../../src/modules/workspace/workspace.repository.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const workspaceInput = { name: 'My team', slug: 'my-team' };

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

async function request(
  userId: string | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api${path}`, {
    method,
    headers: {
      ...(userId ? { authorization: await authorization(app, userId) } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function createWorkspace() {
  const response = await request(DEFAULT_AUTHOR_ID, 'POST', '/workspaces', workspaceInput);
  expect(response.status).toBe(201);
  return WorkspaceResponseSchema.parse(await response.json());
}

async function createInvite(slug: string, role: 'ADMIN' | 'MEMBER', userId = DEFAULT_AUTHOR_ID) {
  const response = await request(userId, 'POST', `/workspaces/${slug}/invites`, { role });
  expect(response.status).toBe(201);
  return CreateInviteResponseSchema.parse(await response.json());
}

async function createUser(email: string, role: WsRole, workspaceId: string) {
  const user = await stand.prisma.user.create({
    data: { emailVerifiedAt: new Date(), name: email.split('@')[0]!, email, passwordHash: '!' },
  });
  await stand.prisma.workspaceMember.create({ data: { workspaceId, userId: user.id, role } });
  return user;
}

async function inviteRecord(slug: string, role: WsRole) {
  const workspace = await stand.prisma.workspace.findUniqueOrThrow({ where: { slug } });
  return stand.prisma.invite.findFirstOrThrow({ where: { workspaceId: workspace.id, role } });
}

describe('GET /api/workspaces/:slug/invites', () => {
  it('lists only active invitations with their creator and without token material', async () => {
    const workspace = await createWorkspace();
    const memberInvite = await createInvite(workspace.slug, 'MEMBER');
    const adminInvite = await createInvite(workspace.slug, 'ADMIN');
    const revokedInvite = await createInvite(workspace.slug, 'MEMBER');
    const expiredInvite = await createInvite(workspace.slug, 'MEMBER');
    const consumedInvite = await createInvite(workspace.slug, 'MEMBER');
    await stand.prisma.invite.update({
      where: { tokenHash: hashToken(revokedInvite.token) },
      data: { revokedAt: new Date() },
    });
    await stand.prisma.invite.update({
      where: { tokenHash: hashToken(expiredInvite.token) },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });
    await stand.prisma.invite.update({
      where: { tokenHash: hashToken(consumedInvite.token) },
      data: { consumedAt: new Date() },
    });
    const activeRows = await stand.prisma.invite.findMany({
      where: {
        tokenHash: { in: [memberInvite, adminInvite].map(({ token }) => hashToken(token)) },
      },
      select: { id: true },
    });

    const response = await request(
      DEFAULT_AUTHOR_ID,
      'GET',
      `/workspaces/${workspace.slug}/invites`,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as unknown[];
    expect(JSON.stringify(body)).not.toContain(memberInvite.token);
    expect(JSON.stringify(body)).not.toContain(adminInvite.token);
    expect(JSON.stringify(body)).not.toContain('tokenHash');
    const invites = ListInvitesResponseSchema.parse(body);
    expect(invites.map(({ id }) => id).sort()).toEqual(activeRows.map(({ id }) => id).sort());
    expect(invites).toHaveLength(2);
    for (const invite of invites) {
      expect(invite.createdBy).toEqual({ id: DEFAULT_AUTHOR_ID, name: 'test-user' });
      expect(['ADMIN', 'MEMBER']).toContain(invite.role);
    }
  });

  it('shows an administrator only active invitations for the MEMBER role', async () => {
    const workspace = await createWorkspace();
    const admin = await createUser('admin@users.invalid', WsRole.ADMIN, workspace.id);
    await createInvite(workspace.slug, 'MEMBER');
    await createInvite(workspace.slug, 'ADMIN');

    const response = await request(admin.id, 'GET', `/workspaces/${workspace.slug}/invites`);

    expect(response.status).toBe(200);
    const invites = ListInvitesResponseSchema.parse(await response.json());
    expect(invites).toHaveLength(1);
    expect(invites[0]?.role).toBe('MEMBER');
  });

  it('returns 403 to a workspace member and 404 to a non-member', async () => {
    const workspace = await createWorkspace();
    const member = await createUser('member@users.invalid', WsRole.MEMBER, workspace.id);
    const outsider = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'outsider',
        email: 'outsider@users.invalid',
        passwordHash: '!',
      },
    });

    expect((await request(member.id, 'GET', `/workspaces/${workspace.slug}/invites`)).status).toBe(
      403,
    );
    expect(
      (await request(outsider.id, 'GET', `/workspaces/${workspace.slug}/invites`)).status,
    ).toBe(404);
    expect((await request(null, 'GET', `/workspaces/${workspace.slug}/invites`)).status).toBe(401);
    expect((await request(DEFAULT_AUTHOR_ID, 'GET', '/workspaces/missing/invites')).status).toBe(
      404,
    );
  });
});

describe('POST /api/invites/:inviteId/revoke', () => {
  it('revokes an active invitation idempotently and makes its token return 410', async () => {
    const workspace = await createWorkspace();
    const invite = await createInvite(workspace.slug, 'MEMBER');
    const row = await stand.prisma.invite.findUniqueOrThrow({
      where: { tokenHash: hashToken(invite.token) },
    });

    const [first, second] = await Promise.all([
      request(DEFAULT_AUTHOR_ID, 'POST', `/invites/${row.id}/revoke`),
      request(DEFAULT_AUTHOR_ID, 'POST', `/invites/${row.id}/revoke`),
    ]);

    expect(first.status).toBe(204);
    expect(second.status).toBe(204);
    expect(await first.text()).toBe('');
    expect(
      (await stand.prisma.invite.findUniqueOrThrow({ where: { id: row.id } })).revokedAt,
    ).not.toBeNull();

    const preview = await request(DEFAULT_AUTHOR_ID, 'POST', '/invites/preview', {
      token: invite.token,
    });
    expect(preview.status).toBe(410);
    expect(InviteGoneResponseSchema.parse(await preview.json()).code).toBe('invite.revoked');
    const accept = await request(DEFAULT_AUTHOR_ID, 'POST', '/invites/accept', {
      token: invite.token,
    });
    expect(accept.status).toBe(410);
    expect(InviteGoneResponseSchema.parse(await accept.json()).code).toBe('invite.revoked');
  });

  it('lets an administrator revoke MEMBER invitations but not ADMIN invitations', async () => {
    const workspace = await createWorkspace();
    const admin = await createUser('admin@users.invalid', WsRole.ADMIN, workspace.id);
    await createInvite(workspace.slug, 'MEMBER');
    await createInvite(workspace.slug, 'ADMIN');
    const memberInvite = await inviteRecord(workspace.slug, WsRole.MEMBER);
    const adminInvite = await inviteRecord(workspace.slug, WsRole.ADMIN);

    expect((await request(admin.id, 'POST', `/invites/${memberInvite.id}/revoke`)).status).toBe(
      204,
    );
    expect((await request(admin.id, 'POST', `/invites/${adminInvite.id}/revoke`)).status).toBe(403);
    expect(
      (await stand.prisma.invite.findUniqueOrThrow({ where: { id: memberInvite.id } })).revokedAt,
    ).not.toBeNull();
    expect(
      (await stand.prisma.invite.findUniqueOrThrow({ where: { id: adminInvite.id } })).revokedAt,
    ).toBeNull();
  });

  it('lets an owner revoke an ADMIN invitation', async () => {
    const workspace = await createWorkspace();
    await createInvite(workspace.slug, 'ADMIN');
    const invite = await inviteRecord(workspace.slug, WsRole.ADMIN);

    expect((await request(DEFAULT_AUTHOR_ID, 'POST', `/invites/${invite.id}/revoke`)).status).toBe(
      204,
    );
    expect(
      (await stand.prisma.invite.findUniqueOrThrow({ where: { id: invite.id } })).revokedAt,
    ).not.toBeNull();
  });

  it('hides revocation from non-members and rejects members and malformed or unknown IDs', async () => {
    const workspace = await createWorkspace();
    const member = await createUser('member@users.invalid', WsRole.MEMBER, workspace.id);
    const outsider = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'outsider',
        email: 'outsider@users.invalid',
        passwordHash: '!',
      },
    });
    await createInvite(workspace.slug, 'MEMBER');
    const invite = await inviteRecord(workspace.slug, WsRole.MEMBER);

    expect((await request(member.id, 'POST', `/invites/${invite.id}/revoke`)).status).toBe(403);
    expect((await request(outsider.id, 'POST', `/invites/${invite.id}/revoke`)).status).toBe(404);
    expect((await request(null, 'POST', `/invites/${invite.id}/revoke`)).status).toBe(401);
    expect((await request(DEFAULT_AUTHOR_ID, 'POST', '/invites/not-an-id/revoke')).status).toBe(
      400,
    );
    expect(
      (await request(DEFAULT_AUTHOR_ID, 'POST', `/invites/${randomUUIDv7()}/revoke`)).status,
    ).toBe(404);
    expect(
      (await stand.prisma.invite.findUniqueOrThrow({ where: { id: invite.id } })).revokedAt,
    ).toBeNull();
  });
});

describe('revocation against acceptance and member removal', () => {
  it('never lets a guest in through a link that was revoked at the same moment', async () => {
    const workspace = await createWorkspace();

    for (let attempt = 0; attempt < 8; attempt++) {
      const invite = await createInvite(workspace.slug, 'MEMBER');
      const row = await stand.prisma.invite.findUniqueOrThrow({
        where: { tokenHash: hashToken(invite.token) },
      });
      const guest = await stand.prisma.user.create({
        data: {
          emailVerifiedAt: new Date(),
          name: 'guest',
          email: `guest-${String(attempt)}@users.invalid`,
          passwordHash: '!',
        },
      });

      const [accept, revoke] = await Promise.all([
        request(guest.id, 'POST', '/invites/accept', { token: invite.token }),
        request(DEFAULT_AUTHOR_ID, 'POST', `/invites/${row.id}/revoke`),
      ]);

      expect(revoke.status).toBe(204);
      const after = await stand.prisma.invite.findUniqueOrThrow({ where: { id: row.id } });
      const membership = await stand.prisma.workspaceMember.findUnique({
        where: { workspaceId_userId: { workspaceId: workspace.id, userId: guest.id } },
      });
      if (accept.status === 200) {
        // The guest won: the link is used, and the late revocation leaves it that way.
        expect(membership).not.toBeNull();
        expect(after.consumedAt).not.toBeNull();
        expect(after.revokedAt).toBeNull();
      } else {
        expect(accept.status).toBe(410);
        expect(InviteGoneResponseSchema.parse(await accept.json()).code).toBe('invite.revoked');
        expect(membership).toBeNull();
        expect(after.consumedAt).toBeNull();
        expect(after.revokedAt).not.toBeNull();
      }
    }
  });

  it('keeps a used link "used" when it is revoked afterwards', async () => {
    const workspace = await createWorkspace();
    const invite = await createInvite(workspace.slug, 'MEMBER');
    const row = await stand.prisma.invite.findUniqueOrThrow({
      where: { tokenHash: hashToken(invite.token) },
    });
    const guest = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'guest',
        email: 'guest@users.invalid',
        passwordHash: '!',
      },
    });
    expect(
      (await request(guest.id, 'POST', '/invites/accept', { token: invite.token })).status,
    ).toBe(200);

    expect((await request(DEFAULT_AUTHOR_ID, 'POST', `/invites/${row.id}/revoke`)).status).toBe(
      204,
    );

    expect(
      (await stand.prisma.invite.findUniqueOrThrow({ where: { id: row.id } })).revokedAt,
    ).toBeNull();
    const preview = await request(guest.id, 'POST', '/invites/preview', { token: invite.token });
    expect(preview.status).toBe(410);
    expect(InviteGoneResponseSchema.parse(await preview.json()).code).toBe('invite.consumed');
  });

  it('refuses the links of a blocked person in the preview and on acceptance (UL-962)', async () => {
    const workspace = await createWorkspace();
    const admin = await createUser('admin@users.invalid', WsRole.ADMIN, workspace.id);
    const { token } = await createInvite(workspace.slug, 'MEMBER', admin.id);
    const guest = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'guest',
        email: 'guest@users.invalid',
        passwordHash: '!',
      },
    });
    const block = (deactivatedAt: Date | null) =>
      stand.prisma.user.update({ where: { id: admin.id }, data: { deactivatedAt } });

    await block(new Date());
    for (const path of ['/invites/preview', '/invites/accept']) {
      const refused = await request(guest.id, 'POST', path, { token });
      expect(refused.status, path).toBe(410);
      expect(InviteGoneResponseSchema.parse(await refused.json()).code, path).toBe(
        'invite.revoked',
      );
    }
    expect(await stand.prisma.workspaceMember.count({ where: { userId: guest.id } })).toBe(0);

    await block(null);
    expect((await request(guest.id, 'POST', '/invites/accept', { token })).status).toBe(200);
  });

  it('revokes the unused links of a removed admin, so they cannot come back through one', async () => {
    const workspace = await createWorkspace();
    const admin = await createUser('admin@users.invalid', WsRole.ADMIN, workspace.id);
    const ownLink = await createInvite(workspace.slug, 'MEMBER', admin.id);
    const usedLink = await createInvite(workspace.slug, 'MEMBER', admin.id);
    const ownerLink = await createInvite(workspace.slug, 'MEMBER');
    const guest = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'guest',
        email: 'guest@users.invalid',
        passwordHash: '!',
      },
    });
    expect(
      (await request(guest.id, 'POST', '/invites/accept', { token: usedLink.token })).status,
    ).toBe(200);

    const removal = await request(
      DEFAULT_AUTHOR_ID,
      'DELETE',
      `/workspaces/${workspace.slug}/members/${admin.id}`,
    );
    expect(removal.status).toBe(204);

    const comeback = await request(admin.id, 'POST', '/invites/accept', { token: ownLink.token });
    expect(comeback.status).toBe(410);
    expect(InviteGoneResponseSchema.parse(await comeback.json()).code).toBe('invite.revoked');
    expect(
      await stand.prisma.workspaceMember.findUnique({
        where: { workspaceId_userId: { workspaceId: workspace.id, userId: admin.id } },
      }),
    ).toBeNull();
    // Only the removed admin's unused links are touched.
    const rows = await stand.prisma.invite.findMany({
      where: { tokenHash: { in: [usedLink, ownerLink].map(({ token }) => hashToken(token)) } },
      select: { revokedAt: true },
    });
    expect(rows.map(({ revokedAt }) => revokedAt)).toEqual([null, null]);
    const list = await request(DEFAULT_AUTHOR_ID, 'GET', `/workspaces/${workspace.slug}/invites`);
    expect(ListInvitesResponseSchema.parse(await list.json())).toHaveLength(1);
  });

  it.each([
    ['removed', 'DELETE', '', undefined, 404],
    ['demoted', 'PATCH', '/role', { role: 'MEMBER' }, 403],
  ] as const)(
    'writes no link when its creator is %s after the permission check',
    async (_change, method, suffix, body, status) => {
      const workspace = await createWorkspace();
      const admin = await createUser('admin@users.invalid', WsRole.ADMIN, workspace.id);
      const repository = stand.apps[0]!.get(WorkspaceRepository);
      const createInviteRow = repository.createInvite.bind(repository);
      const pendingCreate = vi
        .spyOn(repository, 'createInvite')
        .mockImplementationOnce(async (...args) => {
          const change = await request(
            DEFAULT_AUTHOR_ID,
            method,
            `/workspaces/${workspace.slug}/members/${admin.id}${suffix}`,
            body,
          );
          expect(change.ok).toBe(true);
          return createInviteRow(...args);
        });

      try {
        const response = await request(admin.id, 'POST', `/workspaces/${workspace.slug}/invites`, {
          role: 'MEMBER',
        });
        expect(pendingCreate).toHaveBeenCalledOnce();
        expect(response.status).toBe(status);
        expect(await stand.prisma.invite.count({ where: { workspaceId: workspace.id } })).toBe(0);
      } finally {
        pendingCreate.mockRestore();
      }
    },
  );
});
