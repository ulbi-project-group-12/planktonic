// The platform level of ADR-0007 §2 on a real app and database (UL-541): who sees a platform
// route, when a revoked role stops working, and the "no workspace roles" rule of §1.2–1.3.
import { createHash, randomBytes, randomUUIDv7 } from 'node:crypto';
import { Controller, Get, Module } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { RequireAccess } from '../../src/core/access/access.decorator.js';
import { AccessModule } from '../../src/core/access/access.module.js';
import { PlatformRole, WsRole } from '../../src/generated/prisma/client.js';
import { authorization, openAdminMode } from './support/http.js';
import { useStand } from './support/stand.js';

/** No production route uses the platform rule yet (UL-545 brings the first): a probe stands in. */
@Controller('admin/probe')
class PlatformProbeController {
  @Get()
  @RequireAccess({ kind: 'platform', permission: 'platform.settings.read' })
  read() {
    return { ok: true };
  }
}

@Module({ imports: [AccessModule], controllers: [PlatformProbeController] })
class PlatformProbeModule {}

const stand = useStand({
  instances: ['test-api-1'],
  realtime: false,
  modules: [PlatformProbeModule],
});

interface UserOptions {
  platformRole?: PlatformRole | null;
  twoFactor?: boolean;
  emailVerified?: boolean;
}

async function createUser(name: string, options: UserOptions = {}) {
  const { platformRole = null, twoFactor = true, emailVerified = true } = options;
  return stand.prisma.user.create({
    data: {
      name,
      email: `${name}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: emailVerified ? new Date() : null,
      totpEnabledAt: twoFactor ? new Date() : null,
      platformRole,
    },
    select: { id: true },
  });
}

async function call(path: string, auth: string | null, init: RequestInit = {}) {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api${path}`, {
    ...init,
    headers: {
      ...(auth ? { authorization: auth } : {}),
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
  });
}

async function createInvite(workspaceId: string, creatorId: string) {
  const token = randomBytes(32).toString('base64url');
  await stand.prisma.invite.create({
    data: {
      id: randomUUIDv7(),
      workspaceId,
      createdById: creatorId,
      role: WsRole.MEMBER,
      tokenHash: createHash('sha256').update(token).digest('hex'),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
  return token;
}

async function membershipCount(userId: string) {
  const [workspaces, projects, channels] = await Promise.all([
    stand.prisma.workspaceMember.count({ where: { userId } }),
    stand.prisma.projectMember.count({ where: { userId } }),
    stand.prisma.channelMember.count({ where: { userId } }),
  ]);
  return workspaces + projects + channels;
}

describe('platform route access (ADR-0007 §2)', () => {
  it('answers an ordinary user exactly like a route that does not exist', async () => {
    const user = await createUser('ordinary');
    const auth = await authorization(stand.apps[0]!, user.id);

    const probe = await call('/admin/probe', auth);
    const missing = await call('/admin/no-such-route', auth);

    expect(probe.status).toBe(404);
    expect(missing.status).toBe(404);
    const probeBody = (await probe.json()) as Record<string, unknown>;
    const missingBody = (await missing.json()) as Record<string, unknown>;
    expect(probeBody).toEqual({ ...missingBody, message: 'Cannot GET /api/admin/probe' });
    expect(missingBody.message).toBe('Cannot GET /api/admin/no-such-route');
  });

  it('answers a user with an unconfirmed address like a missing route, not email_not_verified', async () => {
    const user = await createUser('unconfirmed', { emailVerified: false });
    const auth = await authorization(stand.apps[0]!, user.id);

    const probe = await call('/admin/probe', auth);
    const missing = await call('/admin/no-such-route', auth);

    expect(probe.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await probe.json()).toEqual({
      ...((await missing.json()) as Record<string, unknown>),
      message: 'Cannot GET /api/admin/probe',
    });
    // Other routes keep their order of checks: the unconfirmed address is still refused there.
    const workspaces = await call('/workspaces', auth);
    expect(workspaces.status).toBe(403);
    await expect(workspaces.json()).resolves.toMatchObject({ code: 'auth.email_not_verified' });
  });

  it('answers 401 without a session, as on any protected route', async () => {
    expect((await call('/admin/probe', null)).status).toBe(401);
  });

  it('serves a platform admin with 2FA in Admin Mode', async () => {
    const admin = await createUser('admin', { platformRole: PlatformRole.PLATFORM_ADMIN });
    const auth = await authorization(stand.apps[0]!, admin.id);
    await openAdminMode(stand.prisma, auth);

    const response = await call('/admin/probe', auth);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it('asks a platform admin with 2FA but without Admin Mode to open it (ADR-0007 §4)', async () => {
    const admin = await createUser('admin', { platformRole: PlatformRole.PLATFORM_ADMIN });

    const response = await call('/admin/probe', await authorization(stand.apps[0]!, admin.id));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: 'platform.admin_mode_required' });
  });

  it('asks again once Admin Mode has expired', async () => {
    const admin = await createUser('admin', { platformRole: PlatformRole.PLATFORM_ADMIN });
    const auth = await authorization(stand.apps[0]!, admin.id);
    await openAdminMode(stand.prisma, auth, new Date(Date.now() - 1000));

    const response = await call('/admin/probe', auth);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: 'platform.admin_mode_required' });
  });

  it('keeps Admin Mode to the session that opened it', async () => {
    const admin = await createUser('admin', { platformRole: PlatformRole.PLATFORM_ADMIN });
    await openAdminMode(stand.prisma, await authorization(stand.apps[0]!, admin.id));

    const otherSession = await call('/admin/probe', await authorization(stand.apps[0]!, admin.id));

    expect(otherSession.status).toBe(403);
    await expect(otherSession.json()).resolves.toMatchObject({
      code: 'platform.admin_mode_required',
    });
  });

  it('asks for 2FA before Admin Mode, even with the mode left open', async () => {
    const admin = await createUser('admin', { platformRole: PlatformRole.PLATFORM_ADMIN });
    const auth = await authorization(stand.apps[0]!, admin.id);
    await openAdminMode(stand.prisma, auth);
    await stand.prisma.user.update({ where: { id: admin.id }, data: { totpEnabledAt: null } });

    const response = await call('/admin/probe', auth);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: 'platform.two_factor_required' });
  });

  it('hides the route from an ordinary user even with an Admin Mode deadline on the session', async () => {
    const user = await createUser('ordinary');
    const auth = await authorization(stand.apps[0]!, user.id);
    await openAdminMode(stand.prisma, auth);

    expect((await call('/admin/probe', auth)).status).toBe(404);
  });

  it('asks a platform admin without 2FA to turn it on', async () => {
    const admin = await createUser('admin', {
      platformRole: PlatformRole.PLATFORM_ADMIN,
      twoFactor: false,
    });

    const response = await call('/admin/probe', await authorization(stand.apps[0]!, admin.id));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: 'platform.two_factor_required' });
  });

  it('stops serving a revoked admin from the next request, with the same token', async () => {
    const admin = await createUser('admin', { platformRole: PlatformRole.PLATFORM_ADMIN });
    const auth = await authorization(stand.apps[0]!, admin.id);
    await openAdminMode(stand.prisma, auth);
    expect((await call('/admin/probe', auth)).status).toBe(200);

    await stand.prisma.user.update({ where: { id: admin.id }, data: { platformRole: null } });

    expect((await call('/admin/probe', auth)).status).toBe(404);
  });

  it('hides the route from a deactivated admin', async () => {
    const admin = await createUser('admin', { platformRole: PlatformRole.PLATFORM_ADMIN });
    const auth = await authorization(stand.apps[0]!, admin.id);

    await stand.prisma.user.update({
      where: { id: admin.id },
      data: { deactivatedAt: new Date() },
    });

    // The token itself is refused for a deactivated account, before any access rule.
    expect((await call('/admin/probe', auth)).status).toBe(401);
  });
});

describe('a platform admin has no workspace roles (ADR-0007 §1.2–1.3)', () => {
  it('refuses to create a workspace', async () => {
    const admin = await createUser('admin', { platformRole: PlatformRole.PLATFORM_ADMIN });

    const response = await call('/workspaces', await authorization(stand.apps[0]!, admin.id), {
      method: 'POST',
      body: JSON.stringify({ name: 'Admin team', slug: 'admin-team' }),
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      code: 'platform.admin_has_no_workspace_roles',
    });
    await expect(stand.prisma.workspace.count({ where: { slug: 'admin-team' } })).resolves.toBe(0);
    await expect(membershipCount(admin.id)).resolves.toBe(0);
  });

  it('refuses to accept an invitation and leaves it unused', async () => {
    const owner = await createUser('owner');
    const workspace = await stand.prisma.workspace.create({
      data: {
        name: 'Team',
        slug: 'team',
        members: { create: { userId: owner.id, role: 'OWNER' } },
      },
    });
    const token = await createInvite(workspace.id, owner.id);
    const admin = await createUser('admin', { platformRole: PlatformRole.PLATFORM_ADMIN });

    // UL-477: the token travels in the body.
    const response = await call('/invites/accept', await authorization(stand.apps[0]!, admin.id), {
      method: 'POST',
      body: JSON.stringify({ token }),
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      code: 'platform.admin_has_no_workspace_roles',
    });
    await expect(membershipCount(admin.id)).resolves.toBe(0);
    const invite = await stand.prisma.invite.findFirstOrThrow({
      where: { workspaceId: workspace.id },
    });
    expect(invite.consumedAt).toBeNull();
  });

  it('waits for a grant that holds the user row and then refuses the invitation', async () => {
    const owner = await createUser('owner');
    const workspace = await stand.prisma.workspace.create({
      data: {
        name: 'Team',
        slug: 'team',
        members: { create: { userId: owner.id, role: 'OWNER' } },
      },
    });
    const token = await createInvite(workspace.id, owner.id);
    const user = await createUser('soon-admin');
    const auth = await authorization(stand.apps[0]!, user.id);

    // A grant as UL-543 will do it: lock the row, check, write the role, commit. The acceptance
    // starts while the lock is held and must see the committed role, not the old NULL.
    let accept: Promise<Response> | undefined;
    await stand.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id}::uuid FOR UPDATE`;
      accept = call('/invites/accept', auth, { method: 'POST', body: JSON.stringify({ token }) });
      // Give the request time to reach its own FOR UPDATE and block on ours.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await tx.user.update({
        where: { id: user.id },
        data: { platformRole: PlatformRole.PLATFORM_ADMIN },
      });
    });

    const response = await accept!;
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      code: 'platform.admin_has_no_workspace_roles',
    });
    await expect(membershipCount(user.id)).resolves.toBe(0);
  });
});
