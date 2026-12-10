// The platform audit journal on real Postgres (UL-542, ADR-0007 §6): the record commits with the
// change in one transaction, a failed record rolls the change back, and the table refuses any
// UPDATE or DELETE whoever sends it.
import { describe, expect, it, vi } from 'vitest';
import { MASK } from '../../src/core/audit/audit-mask.js';
import { AuditRepository } from '../../src/core/audit/audit.repository.js';
import { AuditService } from '../../src/core/audit/audit.service.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const SESSION_ID = '01936b2e-0000-7000-8000-0000000000aa';
// Test-only fake key, assembled at run time so no key-shaped literal sits in the repo.
const FAKE_KEY = ['sk', 'or', 'v1', 'z'.repeat(24), 'TAIL'].join('-');

function audit(): AuditService {
  return stand.apps[0]!.get(AuditService);
}

async function userName(): Promise<string> {
  const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: DEFAULT_AUTHOR_ID } });
  return user.name;
}

/** A stand-in for an admin change: rename the seeded user and record it, in one transaction. */
function renameWithAudit(name: string, action = 'user.rename') {
  return stand.prisma.$transaction(async (tx) => {
    const before = await tx.user.findUniqueOrThrow({ where: { id: DEFAULT_AUTHOR_ID } });
    await tx.user.update({ where: { id: DEFAULT_AUTHOR_ID }, data: { name } });
    return audit().record(tx, {
      actor: { kind: 'user', userId: DEFAULT_AUTHOR_ID, sessionId: SESSION_ID },
      action,
      target: { type: 'user', id: DEFAULT_AUTHOR_ID },
      subjectUserId: DEFAULT_AUTHOR_ID,
      before: { name: before.name, apiKey: FAKE_KEY },
      after: { name, apiKey: null },
      reason: 'support ticket 42',
      request: { requestId: 'req-int-1', ip: '203.0.113.7', userAgent: 'vitest' },
    });
  });
}

describe('audit_log', () => {
  it('commits the record with the change: actor, subject, action, target, masked values, session', async () => {
    const { id } = await renameWithAudit('renamed');

    expect(await userName()).toBe('renamed');
    const row = await stand.prisma.auditLog.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({
      actorKind: 'USER',
      actorUserId: DEFAULT_AUTHOR_ID,
      sessionId: SESSION_ID,
      subjectUserId: DEFAULT_AUTHOR_ID,
      action: 'user.rename',
      targetType: 'user',
      targetId: DEFAULT_AUTHOR_ID,
      before: { name: 'test-user', apiKey: `${MASK}TAIL` },
      after: { name: 'renamed', apiKey: null },
      reason: 'support ticket 42',
      requestId: 'req-int-1',
      ip: '203.0.113.7',
      userAgent: 'vitest',
    });
    expect(JSON.stringify(row)).not.toContain(FAKE_KEY.slice(0, -4));
  });

  it('rolls the change back when the record is invalid (fail-closed)', async () => {
    await expect(renameWithAudit('must-not-stick', 'not-dotted')).rejects.toThrow();

    expect(await userName()).toBe('test-user');
    expect(await stand.prisma.auditLog.count()).toBe(0);
  });

  it('rolls the change back when the database refuses the record (fail-closed)', async () => {
    const repository = stand.apps[0]!.get(AuditRepository);
    const spy = vi
      .spyOn(repository, 'insert')
      .mockRejectedValueOnce(new Error('audit write failed'));
    try {
      await expect(renameWithAudit('must-not-stick')).rejects.toThrow('audit write failed');
    } finally {
      spy.mockRestore();
    }

    expect(await userName()).toBe('test-user');
    expect(await stand.prisma.auditLog.count()).toBe(0);
  });

  it('rolls the record back when the change fails after it', async () => {
    await expect(
      stand.prisma.$transaction(async (tx) => {
        await audit().record(tx, { actor: { kind: 'system', name: 'int' }, action: 'user.rename' });
        throw new Error('the change failed');
      }),
    ).rejects.toThrow('the change failed');

    expect(await stand.prisma.auditLog.count()).toBe(0);
  });

  it('refuses the root client, so a record can never commit apart from its change', async () => {
    await expect(
      audit().record(stand.prisma, { actor: { kind: 'system', name: 'int' }, action: 'a.b' }),
    ).rejects.toThrow(/inside the transaction/);
    expect(await stand.prisma.auditLog.count()).toBe(0);
  });

  it('records CLI and system actors without a user; the database refuses a mismatch', async () => {
    await stand.prisma.$transaction(async (tx) => {
      await audit().record(tx, {
        actor: { kind: 'cli', host: 'prod-1', osUser: 'deploy' },
        action: 'platform_role.grant',
        subjectUserId: DEFAULT_AUTHOR_ID,
        after: { platformRole: 'PLATFORM_ADMIN' },
      });
      await audit().record(tx, {
        actor: { kind: 'system', name: 'seed' },
        action: 'settings.seed',
      });
    });
    const rows = await stand.prisma.auditLog.findMany({ orderBy: { id: 'asc' } });
    expect(rows.map((row) => [row.actorKind, row.actorUserId, row.meta])).toEqual([
      ['CLI', null, { host: 'prod-1', osUser: 'deploy' }],
      ['SYSTEM', null, { system: 'seed' }],
    ]);

    // audit_log_actor_check: a USER row must name the user, a CLI row must not.
    await expect(
      stand.prisma.auditLog.create({ data: { actorKind: 'USER', action: 'a.b' } }),
    ).rejects.toThrow();
    await expect(
      stand.prisma.auditLog.create({
        data: { actorKind: 'CLI', actorUserId: DEFAULT_AUTHOR_ID, action: 'a.b' },
      }),
    ).rejects.toThrow();
    // audit_log_action_check.
    await expect(
      stand.prisma.auditLog.create({ data: { actorKind: 'SYSTEM', action: 'DROP TABLE' } }),
    ).rejects.toThrow();
  });

  it('is append-only in the database: UPDATE and DELETE fail whoever sends them', async () => {
    const { id } = await renameWithAudit('renamed');

    await expect(
      stand.prisma.auditLog.update({ where: { id }, data: { action: 'user.other' } }),
    ).rejects.toThrow(/append-only/);
    await expect(stand.prisma.auditLog.delete({ where: { id } })).rejects.toThrow(/append-only/);
    await expect(stand.prisma.$executeRaw`DELETE FROM audit_log`).rejects.toThrow(/append-only/);
    await expect(
      stand.prisma.$executeRaw`UPDATE audit_log SET reason = 'rewritten'`,
    ).rejects.toThrow(/append-only/);

    const row = await stand.prisma.auditLog.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ action: 'user.rename', reason: 'support ticket 42' });
  });

  it('exposes no HTTP route that deletes or edits audit records', async () => {
    const app = stand.apps[0]!;
    const base = `${await app.getUrl()}/api`;
    for (const method of ['DELETE', 'PATCH', 'PUT']) {
      for (const path of ['/admin/audit', '/admin/audit/1', '/audit', '/audit/1']) {
        // Unmatched routes never reach the auth guard: 404 means no such route, 401 would not.
        const response = await fetch(`${base}${path}`, { method });
        expect(response.status, `${method} ${path}`).toBe(404);
      }
    }
  });
});
