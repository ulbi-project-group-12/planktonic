import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import type { PasswordResetConfirmRequest } from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import { MailService } from '../../../core/mail/mail.service.js';
import { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import { SessionSockets } from '../../../core/realtime/session-sockets.js';
import { SettingsService } from '../../../core/settings/settings.service.js';
import { settingsStub } from '../../../core/settings/settings.testing.js';
import { PasswordPolicyService } from '../password-policy.service.js';
import { TwoFactorRecoveryService } from '../two-factor/two-factor-recovery.service.js';
import type { PasswordResetConsumeOutcome } from './password-reset.repository.js';
import { PasswordResetRepository } from './password-reset.repository.js';
import {
  type PasswordResetContext,
  PasswordResetService,
  type PasswordResetUser,
} from './password-reset.service.js';
import { VoiceRevocationService } from '../../voice/voice-revocation.service.js';

const context: PasswordResetContext = {
  ip: '127.0.0.1',
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/120',
  acceptLanguage: 'en',
};

const user: PasswordResetUser = {
  id: '019a8f00-0000-7000-8000-000000000004',
  email: 'ada@example.com',
  locale: 'en',
};

const validConfirm: PasswordResetConfirmRequest = {
  token: 'A'.repeat(43),
  password: 'a fresh valid passphrase',
  confirmPassword: 'a fresh valid passphrase',
};

const resetOutcome: PasswordResetConsumeOutcome = {
  outcome: 'reset',
  userId: user.id,
  email: user.email,
  locale: 'en',
  tokenId: '019a8f00-0000-7000-8000-000000000005',
  revokedSessionIds: ['session-1', 'session-2'],
  cancelledRecoveryIds: [],
  twoFactorEnabled: true,
  remaining: { passkeys: 0, linked: [] },
};

async function setup({ sockets = true }: { sockets?: boolean } = {}) {
  const repository = {
    findActiveUserByEmail: vi
      .fn<PasswordResetRepository['findActiveUserByEmail']>()
      .mockResolvedValue(user),
    replaceLiveToken: vi.fn<PasswordResetRepository['replaceLiveToken']>().mockResolvedValue(true),
    isUsable: vi.fn<PasswordResetRepository['isUsable']>().mockResolvedValue(true),
    consume: vi.fn<PasswordResetRepository['consume']>().mockResolvedValue(resetOutcome),
  };
  const mail = { enabled: true, send: vi.fn<MailService['send']>().mockResolvedValue(true) };
  const limiter = {
    consume: vi.fn<RateLimiter['consume']>().mockResolvedValue({ allowed: true }),
  };
  const passwordPolicy = {
    validate: vi.fn<PasswordPolicyService['validate']>().mockResolvedValue(undefined),
  };
  const recovery = {
    recordCancelled: vi
      .fn<TwoFactorRecoveryService['recordCancelled']>()
      .mockResolvedValue(undefined),
    removeJobs: vi.fn<TwoFactorRecoveryService['removeJobs']>().mockResolvedValue(undefined),
  };
  const recordSessions = vi.fn().mockResolvedValue(undefined);
  const disconnectSession = vi.fn<SessionSockets['disconnectSession']>();
  const moduleRef = await Test.createTestingModule({
    providers: [
      PasswordResetService,
      { provide: PasswordResetRepository, useValue: repository },
      { provide: MailService, useValue: mail },
      { provide: RateLimiter, useValue: limiter },
      {
        provide: ConfigService,
        useValue: new ConfigService({ APP_PUBLIC_URL: 'https://app.example.com' }),
      },
      { provide: SettingsService, useValue: settingsStub() },
      { provide: PasswordPolicyService, useValue: passwordPolicy },
      { provide: TwoFactorRecoveryService, useValue: recovery },
      { provide: VoiceRevocationService, useValue: { recordSessions } },
      ...(sockets ? [{ provide: SessionSockets, useValue: { disconnectSession } }] : []),
    ],
  }).compile();
  return {
    service: moduleRef.get(PasswordResetService),
    repository,
    mail,
    limiter,
    passwordPolicy,
    recovery,
    recordSessions,
    disconnectSession,
  };
}

describe('PasswordResetService.request', () => {
  it('answers 503 before touching rate limits when mail is disabled', async () => {
    const { service, mail, limiter } = await setup();
    mail.enabled = false;
    await expect(service.request({ email: 'ada@example.com' }, context)).rejects.toMatchObject({
      status: 503,
      response: expect.objectContaining({ code: 'auth.password_reset_unavailable' }) as unknown,
    });
    expect(limiter.consume).not.toHaveBeenCalled();
  });

  it('rate-limits the normalized address and client ip and returns the configured TTL', async () => {
    vi.useFakeTimers();
    try {
      const { service, limiter } = await setup();
      const pending = service.request({ email: ' Ada@Example.com ' }, context);
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toEqual({ expiresInMinutes: 30 });
      expect(limiter.consume).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            scope: expect.stringContaining('password-reset:request:email') as unknown,
            subject: 'ada@example.com',
          }),
          expect.objectContaining({
            scope: expect.stringContaining('password-reset:request:ip') as unknown,
            subject: '127.0.0.1',
          }),
        ]),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers 429 with the request code and a ceiled positive retry after', async () => {
    const { service, limiter } = await setup();
    limiter.consume.mockResolvedValue({ allowed: false, retryAfterMs: 1500 });
    await expect(service.request({ email: 'ada@example.com' }, context)).rejects.toMatchObject({
      status: 429,
      response: expect.objectContaining({
        code: 'auth.too_many_password_reset_requests',
        retryAfterSeconds: 2,
      }) as unknown,
    });
    limiter.consume.mockResolvedValue({ allowed: false, retryAfterMs: 10 });
    await expect(service.request({ email: 'ada@example.com' }, context)).rejects.toMatchObject({
      status: 429,
      response: expect.objectContaining({ retryAfterSeconds: 1 }) as unknown,
    });
  });
});

describe('PasswordResetService.issueForUser', () => {
  it('stores only the token hash and sends the token only in the fragment link', async () => {
    const { service, repository, mail } = await setup();
    await expect(service.issueForUser(user, context)).resolves.toBe(true);
    const stored = repository.replaceLiveToken.mock.calls[0]![0];
    expect(stored.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(mail.send).toHaveBeenCalledWith(
      'password-reset',
      expect.objectContaining({
        to: user.email,
        text: expect.stringMatching(/\/reset-password#[A-Za-z0-9_-]{43}/) as unknown,
        idempotencyKey: `password-reset/${stored.id}`,
      }),
    );
    const sent = mail.send.mock.calls[0]![1];
    const token = /#([A-Za-z0-9_-]{43})/.exec(sent.text)![1];
    expect(stored.tokenHash).not.toContain(token);
  });

  it('answers 503 when mail is disabled', async () => {
    const { service, mail, repository } = await setup();
    mail.enabled = false;
    await expect(service.issueForUser(user, context)).rejects.toMatchObject({
      status: 503,
    });
    expect(repository.replaceLiveToken).not.toHaveBeenCalled();
  });

  it('returns false and sends nothing when the repository refuses the user', async () => {
    const { service, repository, mail } = await setup();
    repository.replaceLiveToken.mockResolvedValue(false);
    await expect(service.issueForUser(user, context)).resolves.toBe(false);
    expect(mail.send).not.toHaveBeenCalled();
  });
});

describe('PasswordResetService.confirm', () => {
  it('maps every failed consume to the uniform 410', async () => {
    const { service, repository } = await setup();
    repository.consume.mockResolvedValue({ outcome: 'invalid' });
    await expect(service.confirm(validConfirm, context)).rejects.toMatchObject({
      status: 410,
      response: expect.objectContaining({ code: 'auth.password_reset_invalid' }) as unknown,
    });
  });

  it('a dead token is 410 before password validation or consuming', async () => {
    const { service, repository, passwordPolicy } = await setup();
    repository.isUsable.mockResolvedValue(false);
    passwordPolicy.validate.mockRejectedValue(new Error('policy failure'));
    await expect(service.confirm(validConfirm, context)).rejects.toMatchObject({
      status: 410,
    });
    expect(passwordPolicy.validate).not.toHaveBeenCalled();
    expect(repository.consume).not.toHaveBeenCalled();
  });

  it('validates the password through the shared policy before consuming', async () => {
    const { service, repository, passwordPolicy } = await setup();
    passwordPolicy.validate.mockRejectedValue(new Error('policy failure'));
    await expect(service.confirm(validConfirm, context)).rejects.toThrow('policy failure');
    expect(repository.consume).not.toHaveBeenCalled();

    passwordPolicy.validate.mockResolvedValue(undefined);
    await expect(service.confirm(validConfirm, context)).resolves.toEqual({
      status: 'password_reset',
      remaining: { passkeys: 0, linked: [] },
    });
    expect(passwordPolicy.validate).toHaveBeenCalledWith(validConfirm.password);
    const [tokenHash, passwordHash] = repository.consume.mock.calls[0]!;
    expect(tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(passwordHash).toMatch(/^\$argon2id\$/);
  });

  it('answers 429 with the attempts code when the confirm limit refuses', async () => {
    const { service, limiter, repository } = await setup();
    limiter.consume.mockResolvedValue({ allowed: false, retryAfterMs: 2500 });
    await expect(service.confirm(validConfirm, context)).rejects.toMatchObject({
      status: 429,
      response: expect.objectContaining({
        code: 'auth.too_many_password_reset_attempts',
        retryAfterSeconds: 3,
      }) as unknown,
    });
    expect(repository.consume).not.toHaveBeenCalled();
  });

  it('disconnects every revoked session and sends a notice without secrets', async () => {
    const { service, disconnectSession, mail } = await setup();
    await expect(service.confirm(validConfirm, context)).resolves.toEqual({
      status: 'password_reset',
      remaining: { passkeys: 0, linked: [] },
    });
    for (const sessionId of resetOutcome.revokedSessionIds) {
      expect(disconnectSession).toHaveBeenCalledWith(sessionId);
    }
    await vi.waitFor(() => {
      expect(mail.send).toHaveBeenCalledWith('password-changed', expect.anything());
    });
    const notice = mail.send.mock.calls.find(([kind]) => kind === 'password-changed')![1];
    expect(notice.text).not.toContain(validConfirm.password);
    expect(notice.text).not.toContain(validConfirm.token);
    expect(notice.text).not.toContain('two-factor authentication stays on');
  });

  it('ends the calls of the revoked sessions in the reset transaction (UL-1098)', async () => {
    const { service, repository, recordSessions } = await setup();
    const tx = {} as never;
    repository.consume.mockImplementation(async (_token, _hash, _record, endCalls) => {
      await endCalls(tx, user.id, ['session-1']);
      return resetOutcome;
    });
    await service.confirm(validConfirm, context);
    expect(recordSessions).toHaveBeenCalledExactlyOnceWith(tx, user.id, ['session-1']);
  });

  it('audits a cancelled recovery, drops its jobs and tells the owner in the notice (UL-811)', async () => {
    const { service, repository, recovery, mail } = await setup();
    const tx = {} as Parameters<TwoFactorRecoveryService['recordCancelled']>[0];
    const row = { id: 'recovery-1', userId: user.id, status: 'PENDING' } as const;
    repository.consume.mockImplementation(async (_token, _hash, record) => {
      await record(tx, row);
      return { ...resetOutcome, cancelledRecoveryIds: [row.id] };
    });
    // A queue that never answers does not hold the reset.
    recovery.removeJobs.mockReturnValue(new Promise(() => undefined));

    await expect(service.confirm(validConfirm, context)).resolves.toEqual({
      status: 'password_reset',
      remaining: { passkeys: 0, linked: [] },
    });

    expect(recovery.recordCancelled).toHaveBeenCalledWith(tx, row, context, 'password_reset');
    expect(recovery.removeJobs).toHaveBeenCalledWith([row.id]);
    await vi.waitFor(() => {
      expect(mail.send).toHaveBeenCalledWith(
        'password-changed',
        expect.objectContaining({
          text: expect.stringContaining('two-factor authentication stays on') as unknown,
        }),
      );
    });
  });

  it('does not claim that 2FA stays on when it was turned off before the reset (UL-811)', async () => {
    const { service, repository, mail } = await setup();
    repository.consume.mockResolvedValue({
      ...resetOutcome,
      cancelledRecoveryIds: ['recovery-1'],
      twoFactorEnabled: false,
    });

    await service.confirm(validConfirm, context);

    await vi.waitFor(() => {
      expect(mail.send).toHaveBeenCalledWith('password-changed', expect.anything());
    });
    const notice = mail.send.mock.calls.find(([kind]) => kind === 'password-changed')![1];
    expect(notice.text).not.toContain('two-factor authentication stays on');
  });

  it('answers and mails what still opens the account, without a login in the answer', async () => {
    const { service, repository, mail } = await setup();
    repository.consume.mockResolvedValue({
      ...resetOutcome,
      remaining: { passkeys: 2, linked: [{ provider: 'github', login: 'ada-hub' }] },
    });

    await expect(service.confirm(validConfirm, context)).resolves.toEqual({
      status: 'password_reset',
      remaining: { passkeys: 2, linked: ['github'] },
    });

    await vi.waitFor(() => {
      expect(mail.send).toHaveBeenCalledWith('password-changed', expect.anything());
    });
    const notice = mail.send.mock.calls.find(([kind]) => kind === 'password-changed')![1];
    expect(notice.text).toContain('2 passkeys; GitHub (ada-hub).');
    expect(notice.subject).not.toContain('ada-hub');
  });

  it('resets without a sockets provider and still sends the notice', async () => {
    const { service, mail } = await setup({ sockets: false });
    await expect(service.confirm(validConfirm, context)).resolves.toEqual({
      status: 'password_reset',
      remaining: { passkeys: 0, linked: [] },
    });
    await vi.waitFor(() => {
      expect(mail.send).toHaveBeenCalledWith('password-changed', expect.anything());
    });
  });
});
