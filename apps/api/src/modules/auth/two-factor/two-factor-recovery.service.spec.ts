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

function setup() {
  const executeAt = new Date('2026-12-16T12:00:00.000Z');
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
  const activate = vi.fn().mockResolvedValue({
    outcome: 'activated',
    userId: USER_ID,
    executeAt,
    supersededIds: [],
  });
  const discardDraft = vi.fn().mockResolvedValue(undefined);
  const mailSend = vi.fn().mockResolvedValue(true);
  const enqueueOrLeaveToSweep = vi.fn().mockResolvedValue(undefined);
  const enqueueActivation = vi.fn().mockResolvedValue(undefined);
  const consume = vi.fn().mockResolvedValue({ allowed: true, retryAfterMs: 0 });
  const config = new ConfigService({
    APP_PUBLIC_URL: 'https://app.example.com',
    TWO_FACTOR_RECOVERY_DELAY_SECONDS: 86_400,
    TWO_FACTOR_ENCRYPTION_KEYS: `v1:${KEY_B64}`,
  });

  const repository = {
    findChallengeUser,
    createDraft,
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
});
