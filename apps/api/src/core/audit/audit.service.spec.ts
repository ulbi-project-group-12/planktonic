import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '../../generated/prisma/client.js';
import { MASK } from './audit-mask.js';
import type { AuditRow } from './audit.repository.js';
import { AuditOutsideTransactionError, AuditService } from './audit.service.js';

const USER_ID = '01936b2e-0000-7000-8000-000000000001';
const SESSION_ID = '01936b2e-0000-7000-8000-000000000002';
const SUBJECT_ID = '01936b2e-0000-7000-8000-000000000003';
const LONG_KEY = ['sk', 'or', 'v1', 'q'.repeat(24), 'LAST'].join('-');

function setup() {
  const insert = vi.fn<(tx: Prisma.TransactionClient, row: AuditRow) => Promise<{ id: string }>>(
    () => Promise.resolve({ id: 'audit-1' }),
  );
  const service = new AuditService({ insert });
  // A transaction client: no $connect, $disconnect, $on, $use, $extends.
  const tx = { auditLog: {} } as unknown as Prisma.TransactionClient;
  return { service, insert, tx };
}

describe('AuditService.record', () => {
  it('writes actor, subject, action, target, masked before/after and the session', async () => {
    const { service, insert, tx } = setup();
    await expect(
      service.record(tx, {
        actor: { kind: 'user', userId: USER_ID, sessionId: SESSION_ID },
        action: 'settings.update',
        target: { type: 'setting', id: 'ai.shared.provider' },
        subjectUserId: SUBJECT_ID,
        before: { baseUrl: 'https://a.example', apiKey: LONG_KEY },
        after: { baseUrl: 'https://b.example', apiKey: null },
        reason: 'rotate provider',
        request: { requestId: 'req-1', ip: '::ffff:127.0.0.1', userAgent: 'Mozilla/5.0' },
      }),
    ).resolves.toEqual({ id: 'audit-1' });

    expect(insert).toHaveBeenCalledWith(tx, {
      actorKind: 'USER',
      actorUserId: USER_ID,
      sessionId: SESSION_ID,
      subjectUserId: SUBJECT_ID,
      impersonationId: null,
      action: 'settings.update',
      targetType: 'setting',
      targetId: 'ai.shared.provider',
      before: { baseUrl: 'https://a.example', apiKey: `${MASK}LAST` },
      after: { baseUrl: 'https://b.example', apiKey: null },
      reason: 'rotate provider',
      requestId: 'req-1',
      ip: '::ffff:127.0.0.1',
      userAgent: 'Mozilla/5.0',
      meta: undefined,
    });
  });

  it('records a CLI actor with its host and OS user and no user or session', async () => {
    const { service, insert, tx } = setup();
    await service.record(tx, {
      actor: { kind: 'cli', host: 'prod-1', osUser: 'deploy' },
      action: 'platform_role.grant',
      subjectUserId: SUBJECT_ID,
      after: { platformRole: 'PLATFORM_ADMIN' },
    });
    expect(insert.mock.calls[0]![1]).toMatchObject({
      actorKind: 'CLI',
      actorUserId: null,
      sessionId: null,
      meta: { host: 'prod-1', osUser: 'deploy' },
      before: undefined,
    });
  });

  it('records a system actor by name', async () => {
    const { service, insert, tx } = setup();
    await service.record(tx, {
      actor: { kind: 'system', name: 'settings-seed' },
      action: 'settings.seed',
    });
    expect(insert.mock.calls[0]![1]).toMatchObject({
      actorKind: 'SYSTEM',
      actorUserId: null,
      meta: { system: 'settings-seed' },
    });
  });

  it('masks a whole secret value and the caller-named fields, meta included', async () => {
    const { service, insert, tx } = setup();
    await service.record(tx, {
      actor: { kind: 'system', name: 'x' },
      action: 'settings.update',
      before: LONG_KEY,
      after: 'short',
      secret: true,
      secretFields: ['relay'],
      meta: { relay: LONG_KEY },
    });
    expect(insert.mock.calls[0]![1]).toMatchObject({
      before: `${MASK}LAST`,
      after: MASK,
      meta: { relay: `${MASK}LAST`, system: 'x' },
    });
  });

  it('drops a malformed IP and clips an oversized user agent instead of failing the change', async () => {
    const { service, insert, tx } = setup();
    await service.record(tx, {
      actor: { kind: 'system', name: 'x' },
      action: 'a.b',
      request: { ip: '1.2.3.4, 5.6.7.8', userAgent: 'u'.repeat(2000) },
    });
    expect(insert.mock.calls[0]![1].ip).toBeNull();
    expect(insert.mock.calls[0]![1].userAgent).toHaveLength(512);
  });

  it.each(['fe80::1%eth0', 'fe80::1%25eth0'])(
    'drops a zoned IPv6 address %s: the inet column refuses it',
    async (ip) => {
      const { service, insert, tx } = setup();
      await service.record(tx, {
        actor: { kind: 'system', name: 'x' },
        action: 'a.b',
        request: { ip },
      });
      expect(insert.mock.calls[0]![1].ip).toBeNull();
    },
  );

  it('keeps a valid IPv4 and IPv6 address', async () => {
    const { service, insert, tx } = setup();
    for (const ip of ['203.0.113.7', '2001:db8::1']) {
      await service.record(tx, {
        actor: { kind: 'system', name: 'x' },
        action: 'a.b',
        request: { ip },
      });
    }
    expect(insert.mock.calls.map(([, row]) => row.ip)).toEqual(['203.0.113.7', '2001:db8::1']);
  });

  it('refuses the root client: the record must share the transaction of the change', async () => {
    const { service, insert } = setup();
    const root = {
      $connect: vi.fn(),
      $transaction: vi.fn(),
      auditLog: {},
    } as unknown as Prisma.TransactionClient;
    await expect(
      service.record(root, { actor: { kind: 'system', name: 'x' }, action: 'a.b' }),
    ).rejects.toBeInstanceOf(AuditOutsideTransactionError);
    expect(insert).not.toHaveBeenCalled();
  });

  it.each([
    ['an undotted action', { action: 'update' }],
    ['an upper-case action', { action: 'Settings.Update' }],
    ['a user actor without a uuid', { actor: { kind: 'user', userId: 'nope' } }],
    ['an unknown actor kind', { actor: { kind: 'robot' } }],
  ])('throws on %s, so the change rolls back', async (_name, patch) => {
    const { service, insert, tx } = setup();
    await expect(
      service.record(tx, {
        actor: { kind: 'system', name: 'x' },
        action: 'a.b',
        ...patch,
      } as never),
    ).rejects.toThrow();
    expect(insert).not.toHaveBeenCalled();
  });

  it('passes a failed write on to the caller, so the change rolls back', async () => {
    const { service, insert, tx } = setup();
    insert.mockRejectedValueOnce(new Error('connection lost'));
    await expect(
      service.record(tx, { actor: { kind: 'system', name: 'x' }, action: 'a.b' }),
    ).rejects.toThrow('connection lost');
  });

  it('offers no way to change or remove a record', () => {
    const methods = Object.getOwnPropertyNames(AuditService.prototype).filter(
      (name) => name !== 'constructor',
    );
    expect(methods).toEqual(['record']);
  });
});
