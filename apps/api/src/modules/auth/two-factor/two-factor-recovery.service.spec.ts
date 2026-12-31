import { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailService } from '../../../core/mail/mail.service.js';
import type { OutboxService } from '../../../core/outbox/outbox.service.js';
import type { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import type { SettingsService } from '../../../core/settings/settings.service.js';
import type { TwoFactorRecoveryQueue } from './two-factor-recovery.queue.js';
import {
  hashRecoveryCancelToken,
  type RecoverableDraftRow,
  type TwoFactorRecoveryRepository,
  type TwoFactorRecoveryUser,
} from './two-factor-recovery.repository.js';
import type { AuditService } from '../../../core/audit/audit.service.js';
import type { Tx } from './two-factor.repository.js';
import { TwoFactorRecoveryService } from './two-factor-recovery.service.js';
import { encryptRecoveryDraftToken } from './two-factor.secrets.js';
import type { VoiceRevocationService } from '../../voice/voice-revocation.service.js';

const USER_ID = '019a8f00-0000-7000-8000-000000000010';
const RECOVERY_ID = '019a8f00-0000-7000-8000-000000000020';
const KEY_B64 = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
const KEY_RING = {
  currentVersion: 'v1',
  keys: new Map([['v1', Buffer.from('0123456789abcdef0123456789abcdef')]]),
};

function makeUser(overrides: Partial<TwoFactorRecoveryUser> = {}): TwoFactorRecoveryUser {
  return {
    id: USER_ID,
    email: 'ada@example.com',
    locale: 'en',
    emailVerifiedAt: new Date('2026-12-01T00:00:00.000Z'),
    totpGeneration: 1,
    totpEnabledAt: new Date('2026-12-01T00:00:00.000Z'),
    deactivatedAt: null,
    platformRole: null,
    ...overrides,
  };
}

function setup(delaySeconds = 86_400) {
  const executeAt = new Date('2026-12-16T12:00:00.000Z');
  let persistedExecuteAt = executeAt;
  const user = makeUser();
  const findChallengeUser = vi.fn().mockResolvedValue({
    id: 'challenge-1',
    userId: USER_ID,
    expiresAt: new Date(Date.now() + 60_000),
    consumedAt: null,
    user,
  });
  const createDraft = vi.fn<TwoFactorRecoveryRepository['createDraft']>().mockResolvedValue({
    status: 'created',
    id: RECOVERY_ID,
    executeAt,
    totpGeneration: 1,
  });
  const updateDraftExecuteAt = vi
    .fn()
    .mockImplementation((_id: string, _expectedExecuteAt: Date, nextExecuteAt: Date) => {
      persistedExecuteAt = nextExecuteAt;
      return Promise.resolve(true);
    });
  const activate = vi.fn().mockImplementation(() =>
    Promise.resolve({
      outcome: 'activated',
      userId: USER_ID,
      executeAt: persistedExecuteAt,
      supersededIds: [],
    }),
  );
  const complete = vi.fn<TwoFactorRecoveryRepository['complete']>();
  const discardDraft = vi.fn().mockResolvedValue(undefined);
  const mailSend = vi.fn<MailService['send']>().mockResolvedValue(true);
  const enqueueOrLeaveToSweep = vi.fn().mockResolvedValue(undefined);
  const enqueueActivation = vi.fn().mockResolvedValue(undefined);
  const consume = vi.fn().mockResolvedValue({ allowed: true, retryAfterMs: 0 });
  const removeOrLeaveAsNoop = vi.fn().mockResolvedValue(undefined);
  const auditRecord = vi.fn<AuditService['record']>().mockResolvedValue({ id: 'audit-1' });
  const outboxAdd = vi.fn().mockResolvedValue({ id: 'outbox-1' });
  const recordAllSessions = vi.fn().mockResolvedValue(undefined);
  const disconnectSession = vi.fn();
  const disconnectSessionNow = vi.fn().mockResolvedValue(undefined);
  const config = new ConfigService({
    APP_PUBLIC_URL: 'https://app.example.com',
    TWO_FACTOR_RECOVERY_DELAY_SECONDS: delaySeconds,
    TWO_FACTOR_ENCRYPTION_KEYS: `v1:${KEY_B64}`,
  });

  const repository = {
    findChallengeUser,
    createDraft,
    updateDraftExecuteAt,
    activate,
    complete,
    discardDraft,
  } as unknown as TwoFactorRecoveryRepository;
  const service = new TwoFactorRecoveryService(
    repository,
    { enabled: true, send: mailSend } as unknown as MailService,
    { consume } as unknown as RateLimiter,
    config as never,
    { describe: () => ({ value: 'TestApp', source: 'env' }) } as unknown as SettingsService,
    {
      enqueueOrLeaveToSweep,
      enqueueActivation,
      removeOrLeaveAsNoop,
    } as unknown as TwoFactorRecoveryQueue,
    { add: outboxAdd } as unknown as OutboxService,
    { record: auditRecord } as unknown as AuditService,
    { disconnectSession, disconnectSessionNow },
    { recordAllSessions } as unknown as VoiceRevocationService,
  );

  return {
    service,
    executeAt,
    createDraft,
    updateDraftExecuteAt,
    activate,
    complete,
    discardDraft,
    mailSend,
    enqueueOrLeaveToSweep,
    enqueueActivation,
    removeOrLeaveAsNoop,
    auditRecord,
    outboxAdd,
    recordAllSessions,
    disconnectSession,
    disconnectSessionNow,
  };
}

const CONTEXT = { ip: '127.0.0.1' };
const TICKET = 'a'.repeat(32);

afterEach(() => {
  vi.useRealTimers();
});

describe('TwoFactorRecoveryService', () => {
  it('records a recovery cancelled by a password reset and removes its jobs (UL-811)', async () => {
    const { service, auditRecord, removeOrLeaveAsNoop } = setup();
    const tx = {} as Tx;

    await service.recordCancelled(
      tx,
      { id: RECOVERY_ID, userId: USER_ID, status: 'PENDING' },
      { ip: '127.0.0.1', requestId: 'request-1' },
      'password_reset',
    );
    await service.removeJobs([RECOVERY_ID]);

    expect(auditRecord).toHaveBeenCalledExactlyOnceWith(tx, {
      actor: { kind: 'user', userId: USER_ID },
      action: 'two_factor.recovery_cancelled',
      target: { type: 'two_factor_recovery', id: RECOVERY_ID },
      subjectUserId: USER_ID,
      before: { status: 'PENDING' },
      after: { status: 'CANCELLED' },
      reason: 'password_reset',
      request: { requestId: 'request-1', ip: '127.0.0.1', userAgent: null },
    });
    expect(removeOrLeaveAsNoop).toHaveBeenCalledExactlyOnceWith(RECOVERY_ID);
  });

  it('refuses recovery when the locked user check in createDraft sees a platform admin', async () => {
    const { service, createDraft, mailSend } = setup();
    createDraft.mockResolvedValueOnce({ status: 'unavailable' });

    await expect(service.request({ ticket: TICKET }, CONTEXT)).rejects.toMatchObject({
      status: 409,
    });
    expect(mailSend).not.toHaveBeenCalled();
  });

  it('refuses recovery with 401 when createDraft sees the challenge was removed or consumed', async () => {
    const { service, createDraft, mailSend } = setup();
    createDraft.mockResolvedValueOnce({ status: 'invalid_challenge' });

    await expect(service.request({ ticket: TICKET }, CONTEXT)).rejects.toMatchObject({
      status: 401,
    });
    expect(mailSend).not.toHaveBeenCalled();
  });

  it('retries transient activation failures after sending without discarding the draft', async () => {
    const { service, activate, discardDraft, mailSend, enqueueOrLeaveToSweep, executeAt } = setup();
    activate.mockRejectedValueOnce(new Error('deadlock')).mockResolvedValueOnce({
      outcome: 'activated',
      userId: USER_ID,
      executeAt,
      supersededIds: [],
    });

    const result = await service.request({ ticket: TICKET }, CONTEXT);

    expect(result).toEqual({ executeAt: executeAt.toISOString() });
    expect(mailSend).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledTimes(2);
    expect(discardDraft).not.toHaveBeenCalled();
    expect(enqueueOrLeaveToSweep).toHaveBeenCalledWith({ id: RECOVERY_ID, executeAt });
  });

  it('enqueues background activation when DB activation keeps failing after mail send', async () => {
    const { service, activate, discardDraft, enqueueActivation, enqueueOrLeaveToSweep } = setup();
    activate.mockRejectedValue(new Error('db unavailable'));

    await expect(service.request({ ticket: TICKET }, CONTEXT)).rejects.toMatchObject({
      status: 503,
    });
    expect(discardDraft).not.toHaveBeenCalled();
    expect(enqueueActivation).toHaveBeenCalledWith(RECOVERY_ID);
    expect(enqueueOrLeaveToSweep).not.toHaveBeenCalled();
  });

  it('activates a confirmed draft from a worker job and queues completion at its original time', async () => {
    const { service, activate, mailSend, enqueueOrLeaveToSweep, executeAt } = setup();

    await expect(service.activateConfirmedDraft(RECOVERY_ID)).resolves.toBe('activated');
    expect(mailSend).not.toHaveBeenCalled();
    expect(activate).toHaveBeenCalledWith(RECOVERY_ID, expect.any(Function));
    expect(enqueueOrLeaveToSweep).toHaveBeenCalledWith({ id: RECOVERY_ID, executeAt });
  });

  it('recovers a stale draft only after confirming mail delivery and preserves its executeAt', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-15T12:00:00.000Z');
    vi.setSystemTime(now);
    const { service, activate, mailSend, enqueueOrLeaveToSweep, executeAt } = setup();
    const token = 'c'.repeat(43);
    const row: RecoverableDraftRow = {
      id: RECOVERY_ID,
      userId: USER_ID,
      totpGeneration: 1,
      executeAt,
      createdAt: new Date('2026-12-15T11:58:00.000Z'),
      draftTokenEncrypted: encryptRecoveryDraftToken(token, KEY_RING),
      user: makeUser(),
    };

    mailSend.mockResolvedValueOnce(false);
    await expect(service.recoverPendingDraft(row, now)).resolves.toBe('deferred');
    expect(activate).not.toHaveBeenCalled();

    mailSend.mockResolvedValueOnce(true);
    await expect(service.recoverPendingDraft(row, now)).resolves.toBe('activated');
    expect(activate).toHaveBeenCalledWith(RECOVERY_ID, expect.any(Function));
    expect(enqueueOrLeaveToSweep).toHaveBeenCalledWith({ id: RECOVERY_ID, executeAt });
  });

  it('pushes executeAt to write time + delay when sweeping a draft whose executeAt is already past', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-15T12:30:00.000Z');
    vi.setSystemTime(now);
    const { service, updateDraftExecuteAt, activate, mailSend, enqueueOrLeaveToSweep } = setup(300);
    const token = 'd'.repeat(43);
    const row: RecoverableDraftRow = {
      id: RECOVERY_ID,
      userId: USER_ID,
      totpGeneration: 1,
      executeAt: new Date('2026-12-15T12:05:00.000Z'),
      createdAt: new Date('2026-12-15T12:00:00.000Z'),
      draftTokenEncrypted: encryptRecoveryDraftToken(token, KEY_RING),
      user: makeUser(),
    };
    const expectedExecuteAt = new Date('2026-12-15T12:35:00.000Z');

    await expect(service.recoverPendingDraft(row, now)).resolves.toBe('activated');
    expect(updateDraftExecuteAt).toHaveBeenCalledWith(
      RECOVERY_ID,
      row.executeAt,
      expectedExecuteAt,
    );
    expect(mailSend).toHaveBeenCalledWith(
      'two-factor-recovery-started',
      expect.objectContaining({
        text: expect.stringContaining('2026-12-15 12:35 UTC') as unknown,
        html: expect.stringContaining('2026-12-15 12:35 UTC') as unknown,
        idempotencyKey: `two-factor-recovery-started/${hashRecoveryCancelToken(token)}/${String(expectedExecuteAt.getTime())}`,
      }),
    );
    expect(activate).toHaveBeenCalledWith(RECOVERY_ID, expect.any(Function));
    expect(enqueueOrLeaveToSweep).toHaveBeenCalledWith({
      id: RECOVERY_ID,
      executeAt: expectedExecuteAt,
    });
  });

  it('counts the full delay from when executeAt is written even when earlier sweep rows took time', async () => {
    vi.useFakeTimers();
    const sweepStartedAt = new Date('2026-12-15T12:30:00.000Z');
    vi.setSystemTime(new Date('2026-12-15T12:32:00.000Z'));
    const { service, updateDraftExecuteAt, mailSend, enqueueOrLeaveToSweep } = setup(300);
    const token = 'g'.repeat(43);
    const row: RecoverableDraftRow = {
      id: RECOVERY_ID,
      userId: USER_ID,
      totpGeneration: 1,
      executeAt: new Date('2026-12-15T12:05:00.000Z'),
      createdAt: new Date('2026-12-15T12:00:00.000Z'),
      draftTokenEncrypted: encryptRecoveryDraftToken(token, KEY_RING),
      user: makeUser(),
    };
    const expectedExecuteAt = new Date('2026-12-15T12:37:00.000Z');

    await expect(service.recoverPendingDraft(row, sweepStartedAt)).resolves.toBe('activated');
    expect(updateDraftExecuteAt).toHaveBeenCalledWith(
      RECOVERY_ID,
      row.executeAt,
      expectedExecuteAt,
    );
    expect(mailSend).toHaveBeenCalledWith(
      'two-factor-recovery-started',
      expect.objectContaining({
        text: expect.stringContaining('2026-12-15 12:37 UTC') as unknown,
        idempotencyKey: `two-factor-recovery-started/${hashRecoveryCancelToken(token)}/${String(expectedExecuteAt.getTime())}`,
      }),
    );
    expect(enqueueOrLeaveToSweep).toHaveBeenCalledWith({
      id: RECOVERY_ID,
      executeAt: expectedExecuteAt,
    });
  });

  it('uses a fresh idempotencyKey when sweep advances executeAt after an earlier accepted send', async () => {
    vi.useFakeTimers();
    const initialNow = new Date('2026-12-15T12:00:00.000Z');
    vi.setSystemTime(initialNow);
    const { service, createDraft, mailSend, activate } = setup(300);
    const initialExecuteAt = new Date('2026-12-15T12:05:00.000Z');
    let capturedCiphertext = '';
    createDraft.mockImplementationOnce((input) => {
      capturedCiphertext = input.draftTokenEncrypted ?? '';
      return Promise.resolve({
        status: 'created',
        id: RECOVERY_ID,
        executeAt: initialExecuteAt,
        totpGeneration: 1,
      });
    });
    activate.mockRejectedValue(new Error('db down'));

    const failedRequest = expect(
      service.request({ ticket: TICKET }, CONTEXT),
    ).rejects.toMatchObject({
      status: 503,
    });
    await vi.runAllTimersAsync();
    await failedRequest;
    const firstKey = mailSend.mock.calls[0]?.[1].idempotencyKey;
    if (!firstKey) throw new Error('Expected idempotencyKey on initial send');

    const sweepNow = new Date('2026-12-15T12:06:00.000Z');
    vi.setSystemTime(sweepNow);
    activate.mockReset();
    activate.mockResolvedValue({
      outcome: 'activated',
      userId: USER_ID,
      executeAt: new Date('2026-12-15T12:11:00.000Z'),
      supersededIds: [],
    });
    const row: RecoverableDraftRow = {
      id: RECOVERY_ID,
      userId: USER_ID,
      totpGeneration: 1,
      executeAt: initialExecuteAt,
      createdAt: initialNow,
      draftTokenEncrypted: capturedCiphertext,
      user: makeUser(),
    };

    await expect(service.recoverPendingDraft(row, sweepNow)).resolves.toBe('activated');
    const secondKey = mailSend.mock.calls[1]?.[1].idempotencyKey;
    expect(secondKey).not.toBe(firstKey);
    expect(secondKey).toBe(
      `${firstKey.slice(0, firstKey.lastIndexOf('/'))}/${String(new Date('2026-12-15T12:11:00.000Z').getTime())}`,
    );
  });

  it('keeps the original executeAt when now + delay is well before it', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-15T12:00:00.000Z');
    vi.setSystemTime(now);
    const { service, updateDraftExecuteAt, activate, mailSend, enqueueOrLeaveToSweep } = setup(300);
    const token = 'e'.repeat(43);
    const originalExecuteAt = new Date('2026-12-16T12:00:00.000Z');
    const row: RecoverableDraftRow = {
      id: RECOVERY_ID,
      userId: USER_ID,
      totpGeneration: 1,
      executeAt: originalExecuteAt,
      createdAt: new Date('2026-12-15T11:58:00.000Z'),
      draftTokenEncrypted: encryptRecoveryDraftToken(token, KEY_RING),
      user: makeUser(),
    };

    await expect(service.recoverPendingDraft(row, now)).resolves.toBe('activated');
    expect(updateDraftExecuteAt).toHaveBeenCalledWith(
      RECOVERY_ID,
      originalExecuteAt,
      originalExecuteAt,
    );
    expect(mailSend).toHaveBeenCalledWith(
      'two-factor-recovery-started',
      expect.objectContaining({
        text: expect.stringContaining('2026-12-16 12:00 UTC') as unknown,
        html: expect.stringContaining('2026-12-16 12:00 UTC') as unknown,
      }),
    );
    expect(activate).toHaveBeenCalledWith(RECOVERY_ID, expect.any(Function));
    expect(enqueueOrLeaveToSweep).toHaveBeenCalledWith({
      id: RECOVERY_ID,
      executeAt: originalExecuteAt,
    });
  });

  it('stops without sending mail or activating when the draft is no longer DRAFT or executeAt moved', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-15T12:30:00.000Z');
    vi.setSystemTime(now);
    const { service, updateDraftExecuteAt, activate, mailSend, enqueueOrLeaveToSweep } = setup(300);
    const token = 'f'.repeat(43);
    const row: RecoverableDraftRow = {
      id: RECOVERY_ID,
      userId: USER_ID,
      totpGeneration: 1,
      executeAt: new Date('2026-12-15T12:05:00.000Z'),
      createdAt: new Date('2026-12-15T12:00:00.000Z'),
      draftTokenEncrypted: encryptRecoveryDraftToken(token, KEY_RING),
      user: makeUser(),
    };
    updateDraftExecuteAt.mockResolvedValueOnce(false);

    await expect(service.recoverPendingDraft(row, now)).resolves.toBe('deferred');
    expect(updateDraftExecuteAt).toHaveBeenCalledWith(
      RECOVERY_ID,
      row.executeAt,
      new Date('2026-12-15T12:35:00.000Z'),
    );
    expect(mailSend).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    expect(enqueueOrLeaveToSweep).not.toHaveBeenCalled();
  });

  it('records revoked session disconnects in the outbox during complete() and publishes reliably via disconnectRevokedSessions', async () => {
    const {
      service,
      complete,
      outboxAdd,
      recordAllSessions,
      disconnectSession,
      disconnectSessionNow,
      executeAt,
    } = setup();
    const sessionIds = ['019a8f00-0000-7000-8000-000000000031'];
    const fakeTx = {} as never;
    complete.mockImplementationOnce(async (_id, record) => {
      await record(fakeTx, {
        kind: 'completed',
        userId: USER_ID,
        email: 'ada@example.com',
        locale: 'en',
        executeAt,
        revokedSessionIds: sessionIds,
      });
      return {
        outcome: 'completed',
        user: { id: USER_ID, email: 'ada@example.com', locale: 'en' },
        executeAt,
        revokedSessionIds: sessionIds,
      };
    });

    await expect(service.complete(RECOVERY_ID)).resolves.toBe('completed');
    expect(outboxAdd).toHaveBeenCalledWith(fakeTx, 'two_factor.recovery_disconnect_sessions', {
      sessionIds,
    });
    expect(disconnectSession).toHaveBeenCalledWith(sessionIds[0]);
    // Every call of the user ends with the same commit (UL-1098).
    expect(recordAllSessions).toHaveBeenCalledExactlyOnceWith(fakeTx, USER_ID);

    await expect(service.disconnectRevokedSessions(sessionIds)).resolves.toBeUndefined();
    expect(disconnectSessionNow).toHaveBeenCalledWith(sessionIds[0]);

    disconnectSessionNow.mockRejectedValueOnce(new Error('Redis relay is not ready'));
    await expect(service.disconnectRevokedSessions(sessionIds)).rejects.toThrow('not ready');
  });
});
