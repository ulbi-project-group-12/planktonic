// The platform-admin commands of the server CLI on real Postgres (UL-543, ADR-0007 §3): the CLI's
// own application context (CliModule, as cli.ts starts it) grants, revokes, resets 2FA and lists,
// each change commits with its audit record, refusals write nothing, and the user-row lock makes
// grant and a concurrent membership insert serialize (decision 1.3).
import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CliModule } from '../../src/cli/cli.module.js';
import {
  type CliActor,
  PlatformAdminService,
} from '../../src/cli/platform-admin/platform-admin.service.js';
import { EXIT, runCommand } from '../../src/cli/run-cli.js';
import { PlatformRole, WsRole } from '../../src/generated/prisma/client.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const actor: CliActor = { kind: 'cli', host: 'int-host', osUser: 'int-user' };

let cli: INestApplicationContext | undefined;

beforeAll(async () => {
  cli = await NestFactory.createApplicationContext(CliModule, { logger: false });
});

afterAll(async () => {
  await cli?.close();
});

function service(): PlatformAdminService {
  return cli!.get(PlatformAdminService);
}

interface UserOptions {
  platformRole?: PlatformRole | null;
  twoFactor?: boolean;
  emailVerified?: boolean;
  deactivated?: boolean;
}

async function createUser(name: string, options: UserOptions = {}) {
  const {
    platformRole = null,
    twoFactor = true,
    emailVerified = true,
    deactivated = false,
  } = options;
  return stand.prisma.user.create({
    data: {
      name,
      email: `${name}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: emailVerified ? new Date() : null,
      totpEnabledAt: twoFactor ? new Date() : null,
      totpSecretEncrypted: twoFactor ? 'sealed' : null,
      platformRole,
      deactivatedAt: deactivated ? new Date() : null,
    },
    select: { id: true, email: true },
  });
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, output: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

async function role(userId: string) {
  const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
  return user.platformRole;
}

describe('platform-admin CLI', () => {
  it('grants the role by a case-insensitive email and records it with the CLI actor', async () => {
    const user = await createUser('ops');
    const io = capture();

    const code = await runCommand(
      { kind: 'platform-admin.grant', email: 'OPS@users.INVALID', reason: 'first admin' },
      service(),
      actor,
      io.output,
    );

    expect(code).toBe(EXIT.ok);
    expect(io.out[0]).toContain('Granted PLATFORM_ADMIN to ops@users.invalid');
    expect(await role(user.id)).toBe(PlatformRole.PLATFORM_ADMIN);
    const [record] = await stand.prisma.auditLog.findMany();
    expect(record).toMatchObject({
      actorKind: 'CLI',
      actorUserId: null,
      subjectUserId: user.id,
      action: 'platform_role.grant',
      targetType: 'user',
      targetId: user.id,
      before: { platformRole: null },
      after: { platformRole: 'PLATFORM_ADMIN' },
      reason: 'first admin',
      meta: { host: 'int-host', osUser: 'int-user' },
    });
  });

  it.each([
    ['without 2FA', { twoFactor: false }, 'platform.two_factor_required'],
    ['with an unconfirmed email', { emailVerified: false }, 'platform.email_not_verified'],
    ['with a banned account', { deactivated: true }, 'platform.user_deactivated'],
  ])('refuses a user %s with exit code 1 and writes nothing', async (_, options, errorCode) => {
    const user = await createUser('candidate', options);
    const io = capture();

    const code = await runCommand(
      { kind: 'platform-admin.grant', email: user.email, reason: null },
      service(),
      actor,
      io.output,
    );

    expect(code).toBe(EXIT.failed);
    expect(io.err[0]).toContain(`[${errorCode}]`);
    expect(await role(user.id)).toBeNull();
    expect(await stand.prisma.auditLog.count()).toBe(0);
  });

  it('refuses a user with a workspace membership and points to a separate account', async () => {
    const user = await createUser('worker');
    const workspace = await stand.prisma.workspace.create({ data: { name: 'W', slug: 'w' } });
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: user.id, role: WsRole.MEMBER },
    });
    const io = capture();

    const code = await runCommand(
      { kind: 'platform-admin.grant', email: user.email, reason: null },
      service(),
      actor,
      io.output,
    );

    expect(code).toBe(EXIT.failed);
    expect(io.err[0]).toContain('[platform.admin_has_no_workspace_roles]');
    expect(io.err[1]).toContain('Create a separate account for administration');
    expect(await role(user.id)).toBeNull();
  });

  it('waits for a membership insert that holds the user row, then refuses (decision 1.3)', async () => {
    const user = await createUser('racer');
    const workspace = await stand.prisma.workspace.create({ data: { name: 'R', slug: 'r' } });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });

    // What workspace.invite.accept does: lock the user row, then insert the membership.
    const accept = stand.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id}::uuid FOR UPDATE`;
      locked();
      await tx.workspaceMember.create({
        data: { workspaceId: workspace.id, userId: user.id, role: WsRole.MEMBER },
      });
      await released;
    });
    await lockTaken;

    const grant = service()
      .grant({ email: user.email, reason: null, actor })
      .then(
        () => 'granted',
        (error: unknown) => (error as { code?: string }).code,
      );
    // Give grant time to reach the lock; it must still be waiting.
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await accept;

    expect(await grant).toBe('platform.admin_has_no_workspace_roles');
    expect(await role(user.id)).toBeNull();
  });

  it('revokes the role and records it', async () => {
    const user = await createUser('former', { platformRole: PlatformRole.PLATFORM_ADMIN });

    await service().revoke({ email: user.email, reason: 'left the team', actor });

    expect(await role(user.id)).toBeNull();
    const [record] = await stand.prisma.auditLog.findMany();
    expect(record).toMatchObject({
      actorKind: 'CLI',
      action: 'platform_role.revoke',
      before: { platformRole: 'PLATFORM_ADMIN' },
      after: { platformRole: null },
      reason: 'left the team',
    });
  });

  it('resets 2FA of an admin: secret and recovery codes go, the role stays, the reset is recorded', async () => {
    const user = await createUser('lost-phone', { platformRole: PlatformRole.PLATFORM_ADMIN });
    await stand.prisma.twoFactorBackupCode.createMany({
      data: [
        { userId: user.id, codeHash: 'h1' },
        { userId: user.id, codeHash: 'h2' },
      ],
    });

    await service().resetTwoFactor({ email: user.email, reason: 'lost phone', actor });

    const after = await stand.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after).toMatchObject({
      totpEnabledAt: null,
      totpSecretEncrypted: null,
      totpLastStep: null,
      platformRole: PlatformRole.PLATFORM_ADMIN,
    });
    expect(await stand.prisma.twoFactorBackupCode.count({ where: { userId: user.id } })).toBe(0);
    const [record] = await stand.prisma.auditLog.findMany();
    expect(record).toMatchObject({
      action: 'two_factor.reset',
      subjectUserId: user.id,
      meta: { backupCodesDeleted: 2, host: 'int-host', osUser: 'int-user' },
    });
  });

  it('lists the admins and records the read', async () => {
    await createUser('b-admin', { platformRole: PlatformRole.PLATFORM_ADMIN });
    await createUser('a-admin', { platformRole: PlatformRole.PLATFORM_ADMIN });
    await createUser('plain');

    const admins = await service().list({ actor });

    expect(admins.map((a) => a.email)).toEqual(['a-admin@users.invalid', 'b-admin@users.invalid']);
    const [record] = await stand.prisma.auditLog.findMany();
    expect(record).toMatchObject({ action: 'platform_role.list', meta: { count: 2 } });
  });
});
