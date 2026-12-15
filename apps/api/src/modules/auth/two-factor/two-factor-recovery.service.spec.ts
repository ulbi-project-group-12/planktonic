import { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import type { MailService } from '../../../core/mail/mail.service.js';
import type { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import type { SettingsService } from '../../../core/settings/settings.service.js';
import type { TwoFactorRecoveryQueue } from './two-factor-recovery.queue.js';
import {
  type RecoverableDraftRow,
  type TwoFactorRecoveryRepository,
  type TwoFactorRecoveryUser,
} from './two-factor-recovery.repository.js';
import { TwoFactorRecoveryService } from './two-factor-recovery.service.js';
import { encryptRecoveryDraftToken } from './two-factor.secrets.js';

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
  const createDraft = vi.fn().mockResolvedValue({
    status: 'created',
    id: RECOVERY_ID,
    executeAt,
    totpGeneration: 1,
  });
  const updateDraftExecuteAt = vi.fn().mockImplementation((_id: string, nextExecuteAt: Date) => {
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
  const discardDraft = vi.fn().mockResolvedValue(undefined);
  const mailSend = vi.fn().mockResolvedValue(true);
  const enqueueOrLeaveToSweep = vi.fn().mockResolvedValue(undefined);
  const enqueueActivation = vi.fn().mockResolvedValue(undefined);
  const consume = vi.fn().mockResolvedValue({ allowed: true, retryAfterMs: 0 });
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
    discardDraft,
  } as unknown as TwoFactorRecoveryRepository;
  const service = new TwoFactorRecoveryService(
    repository,
    { enabled: true, send: mailSend } as unknown as MailService,
    { consume } as unknown as RateLimiter,
    config as never,
    { describe: () => ({ value: 'TestApp', source: 'env' }) } as unknown as SettingsService,
    { enqueueOrLeaveToSweep, enqueueActivation } as unknown as TwoFactorRecoveryQueue,
  );

  return {
    service,
    executeAt,
    createDraft,
    updateDraftExecuteAt,
    activate,
    discardDraft,
    mailSend,
    enqueueOrLeaveToSweep,
    enqueueActivation,
  };
}

const CONTEXT = { ip: '127.0.0.1' };
const TICKET = 'a'.repeat(32);

describe('TwoFactorRecoveryService', () => {
  it('refuses recovery when the locked user check in createDraft sees a platform admin', async () => {
    const { service, createDraft, mailSend } = setup();
    createDraft.mockResolvedValueOnce({ status: 'unavailable' });

    await expect(service.request({ ticket: TICKET }, CONTEXT)).rejects.toMatchObject({
      status: 409,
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
    await expect(
      service.recoverPendingDraft(row, new Date('2026-12-15T12:00:00.000Z')),
    ).resolves.toBe('deferred');
    expect(activate).not.toHaveBeenCalled();

    mailSend.mockResolvedValueOnce(true);
    await expect(
      service.recoverPendingDraft(row, new Date('2026-12-15T12:00:00.000Z')),
    ).resolves.toBe('activated');
    expect(activate).toHaveBeenCalledWith(RECOVERY_ID, expect.any(Function));
    expect(enqueueOrLeaveToSweep).toHaveBeenCalledWith({ id: RECOVERY_ID, executeAt });
  });

  it('pushes executeAt to now + delay when sweeping a draft whose executeAt is already past', async () => {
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
    const now = new Date('2026-12-15T12:30:00.000Z');
    const expectedExecuteAt = new Date('2026-12-15T12:35:00.000Z');

    await expect(service.recoverPendingDraft(row, now)).resolves.toBe('activated');
    expect(updateDraftExecuteAt).toHaveBeenCalledWith(RECOVERY_ID, expectedExecuteAt);
    expect(mailSend).toHaveBeenCalledWith(
      'two-factor-recovery-started',
      expect.objectContaining({
        text: expect.stringContaining('2026-12-15 12:35 UTC') as unknown,
        html: expect.stringContaining('2026-12-15 12:35 UTC') as unknown,
      }),
    );
    expect(activate).toHaveBeenCalledWith(RECOVERY_ID, expect.any(Function));
    expect(enqueueOrLeaveToSweep).toHaveBeenCalledWith({
      id: RECOVERY_ID,
      executeAt: expectedExecuteAt,
    });
  });

  it('keeps the original executeAt when now + delay is well before it', async () => {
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
    const now = new Date('2026-12-15T12:00:00.000Z');

    await expect(service.recoverPendingDraft(row, now)).resolves.toBe('activated');
    expect(updateDraftExecuteAt).toHaveBeenCalledWith(RECOVERY_ID, originalExecuteAt);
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

  it('stops without sending mail or activating when the draft is no longer DRAFT', async () => {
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

    await expect(
      service.recoverPendingDraft(row, new Date('2026-12-15T12:30:00.000Z')),
    ).resolves.toBe('deferred');
    expect(mailSend).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    expect(enqueueOrLeaveToSweep).not.toHaveBeenCalled();
  });
});
