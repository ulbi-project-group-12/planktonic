import { describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../../core/audit/audit.service.js';
import { PlatformRole } from '../../generated/prisma/client.js';
import { EXIT, runCommand } from '../run-cli.js';
import type {
  MembershipCounts,
  PlatformAdminCandidate,
  PlatformAdminRepository,
  Tx,
} from './platform-admin.repository.js';
import {
  type CliActor,
  PlatformAdminError,
  PlatformAdminService,
} from './platform-admin.service.js';

const actor: CliActor = { kind: 'cli', host: 'api-1', osUser: 'node' };
const USER_ID = '01936b2e-0000-7000-8000-000000000001';
const TX = { tx: true } as unknown as Tx;

function candidate(overrides: Partial<PlatformAdminCandidate> = {}): PlatformAdminCandidate {
  return {
    id: USER_ID,
    email: 'admin@example.com',
    name: 'Admin',
    platformRole: null,
    emailVerifiedAt: new Date(),
    totpEnabledAt: new Date(),
    deactivatedAt: null,
    ...overrides,
  };
}

function setup(
  user: PlatformAdminCandidate | null,
  memberships: MembershipCounts = { workspaces: 0, projects: 0, channels: 0 },
) {
  const repository = {
    transaction: vi.fn((fn: (tx: Tx) => Promise<unknown>) => fn(TX)),
    lockUserByEmail: vi.fn(() => Promise.resolve(user)),
    countMemberships: vi.fn(() => Promise.resolve(memberships)),
    setPlatformRole: vi.fn(() => Promise.resolve(undefined)),
    resetTwoFactor: vi.fn(() => Promise.resolve({ backupCodes: 8 })),
    listAdmins: vi.fn(() => Promise.resolve([])),
  };
  const audit = { record: vi.fn(() => Promise.resolve({ id: 'audit-1' })) };
  const service = new PlatformAdminService(
    repository as unknown as PlatformAdminRepository,
    audit as unknown as AuditService,
  );
  return { service, repository, audit };
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(PlatformAdminError);
  return (error as PlatformAdminError).code;
}

describe('PlatformAdminService.grant', () => {
  const input = { email: 'ADMIN@example.com', reason: 'first admin', actor };

  it('grants the role and records it in the same transaction', async () => {
    const { service, repository, audit } = setup(candidate());

    await expect(service.grant(input)).resolves.toEqual({
      id: USER_ID,
      email: 'admin@example.com',
    });

    expect(repository.lockUserByEmail).toHaveBeenCalledWith(TX, 'ADMIN@example.com');
    expect(repository.setPlatformRole).toHaveBeenCalledWith(
      TX,
      USER_ID,
      PlatformRole.PLATFORM_ADMIN,
    );
    expect(audit.record).toHaveBeenCalledWith(TX, {
      actor,
      action: 'platform_role.grant',
      target: { type: 'user', id: USER_ID },
      subjectUserId: USER_ID,
      before: { platformRole: null },
      after: { platformRole: PlatformRole.PLATFORM_ADMIN },
      reason: 'first admin',
    });
  });

  it.each([
    ['no such user', null, 'platform.user_not_found'],
    [
      'already admin',
      candidate({ platformRole: PlatformRole.PLATFORM_ADMIN }),
      'platform.already_admin',
    ],
    ['deactivated', candidate({ deactivatedAt: new Date() }), 'platform.user_deactivated'],
    ['email not confirmed', candidate({ emailVerifiedAt: null }), 'platform.email_not_verified'],
    ['no 2FA', candidate({ totpEnabledAt: null }), 'platform.two_factor_required'],
  ])('refuses: %s, and writes nothing', async (_, user, code) => {
    const { service, repository, audit } = setup(user);

    expect(await refusal(service.grant(input))).toBe(code);
    expect(repository.setPlatformRole).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it.each([
    [{ workspaces: 1, projects: 0, channels: 0 }],
    [{ workspaces: 0, projects: 1, channels: 0 }],
    [{ workspaces: 0, projects: 0, channels: 1 }],
  ])('refuses a user with any membership (%j) and suggests a separate account', async (counts) => {
    const { service, repository } = setup(candidate(), counts);

    const error = await service.grant(input).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'platform.admin_has_no_workspace_roles' });
    expect((error as PlatformAdminError).hint).toContain('separate account');
    expect(repository.setPlatformRole).not.toHaveBeenCalled();
  });
});

describe('PlatformAdminService.revoke', () => {
  it('takes the role away and records it', async () => {
    const { service, repository, audit } = setup(
      candidate({ platformRole: PlatformRole.PLATFORM_ADMIN }),
    );

    await service.revoke({ email: 'admin@example.com', reason: null, actor });

    expect(repository.setPlatformRole).toHaveBeenCalledWith(TX, USER_ID, null);
    expect(audit.record).toHaveBeenCalledWith(
      TX,
      expect.objectContaining({
        action: 'platform_role.revoke',
        before: { platformRole: PlatformRole.PLATFORM_ADMIN },
        after: { platformRole: null },
      }),
    );
  });

  it('refuses a user who is not an admin', async () => {
    const { service, audit } = setup(candidate());

    expect(await refusal(service.revoke({ email: 'a@b.c', reason: null, actor }))).toBe(
      'platform.not_admin',
    );
    expect(audit.record).not.toHaveBeenCalled();
  });
});

describe('PlatformAdminService.resetTwoFactor', () => {
  it('turns 2FA off for an admin, keeps the role and records it', async () => {
    const { service, repository, audit } = setup(
      candidate({ platformRole: PlatformRole.PLATFORM_ADMIN }),
    );

    await service.resetTwoFactor({ email: 'a@b.c', reason: 'lost phone', actor });

    expect(repository.resetTwoFactor).toHaveBeenCalledWith(TX, USER_ID);
    expect(repository.setPlatformRole).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      TX,
      expect.objectContaining({
        action: 'two_factor.reset',
        reason: 'lost phone',
        meta: { backupCodesDeleted: 8 },
      }),
    );
  });

  it('refuses an ordinary user: their 2FA is reset from the admin area, not the CLI', async () => {
    const { service, repository } = setup(candidate());

    expect(await refusal(service.resetTwoFactor({ email: 'a@b.c', reason: null, actor }))).toBe(
      'platform.not_admin',
    );
    expect(repository.resetTwoFactor).not.toHaveBeenCalled();
  });

  it('refuses an admin without 2FA', async () => {
    const { service } = setup(
      candidate({ platformRole: PlatformRole.PLATFORM_ADMIN, totpEnabledAt: null }),
    );

    expect(await refusal(service.resetTwoFactor({ email: 'a@b.c', reason: null, actor }))).toBe(
      'platform.two_factor_not_enabled',
    );
  });
});

describe('runCommand', () => {
  function capture() {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      output: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) },
    };
  }

  it('prints a refusal with its code and hint and exits with 1', async () => {
    const { service } = setup(candidate({ totpEnabledAt: null }));
    const io = capture();

    const code = await runCommand(
      { kind: 'platform-admin.grant', email: 'a@b.c', reason: null },
      service,
      actor,
      io.output,
    );

    expect(code).toBe(EXIT.failed);
    expect(io.out).toEqual([]);
    expect(io.err[0]).toBe(
      'error [platform.two_factor_required]: admin@example.com has no two-factor authentication',
    );
    expect(io.err[1]).toContain('turn on 2FA');
  });

  it('prints the admins as a table and records the read', async () => {
    const { service, repository, audit } = setup(null);
    repository.listAdmins.mockResolvedValueOnce([
      {
        id: USER_ID,
        email: 'admin@example.com',
        name: 'Admin',
        totpEnabledAt: new Date(),
        deactivatedAt: null,
      },
    ] as never);
    const io = capture();

    expect(await runCommand({ kind: 'platform-admin.list' }, service, actor, io.output)).toBe(
      EXIT.ok,
    );
    expect(io.out[0]).toMatch(/^EMAIL\s+NAME\s+2FA\s+DEACTIVATED\s+ID$/);
    expect(io.out[1]).toMatch(/^admin@example\.com\s+Admin\s+on\s+-\s+01936b2e/);
    expect(audit.record).toHaveBeenCalledWith(TX, {
      actor,
      action: 'platform_role.list',
      meta: { count: 1 },
    });
  });

  it('lets an unexpected error through to cli.ts', async () => {
    const { service, repository } = setup(candidate());
    repository.lockUserByEmail.mockRejectedValueOnce(new Error('database is down'));

    await expect(
      runCommand(
        { kind: 'platform-admin.grant', email: 'a@b.c', reason: null },
        service,
        actor,
        capture().output,
      ),
    ).rejects.toThrow('database is down');
  });
});
