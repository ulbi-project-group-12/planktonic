import {
  LoginResponseSchema,
  LoginTwoFactorRequiredResponseSchema,
  TwoFactorSetupConfirmResponseSchema,
  TwoFactorSetupStartResponseSchema,
  TwoFactorStatusResponseSchema,
} from '@app/contracts';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseTwoFactorKeyRing } from '../../src/core/config/env.js';
import { LogMailTransport } from '../../src/core/mail/log.transport.js';
import { TwoFactorRecoveryCompletedPayloadSchema } from '../../src/core/outbox/outbox-events.js';
import type { MailMessage } from '../../src/core/mail/mail.types.js';
import { claimEmailOwnership } from '../../src/modules/auth/email-ownership.js';
import { SessionRepository } from '../../src/modules/auth/session/session.repository.js';
import { totpAt } from '../../src/modules/auth/two-factor/totp.js';
import {
  backupCodeHash,
  decryptRecoveryDraftToken,
  decryptTotpSecret,
  encryptRecoveryDraftToken,
  encryptTotpSecret,
} from '../../src/modules/auth/two-factor/two-factor.secrets.js';
import {
  decryptAppleToken,
  encryptAppleToken,
} from '../../src/modules/auth/apple/apple.secrets.js';
import { TwoFactorKeyRotationRepository } from '../../src/modules/auth/two-factor/two-factor-key-rotation.repository.js';
import { reencryptTwoFactorSecrets } from '../../src/modules/auth/two-factor/two-factor-reencryption.js';
import {
  hashRecoveryCancelToken,
  TwoFactorRecoveryRepository,
} from '../../src/modules/auth/two-factor/two-factor-recovery.repository.js';
import { TwoFactorRecoveryService } from '../../src/modules/auth/two-factor/two-factor-recovery.service.js';
import { TwoFactorRepository } from '../../src/modules/auth/two-factor/two-factor.repository.js';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import { createMailbox } from './support/mail.js';
import { caseTimeout } from './support/wait.js';
import { useStand } from './support/stand.js';

const passwordBreach = vi
  .spyOn(PasswordBreachService.prototype, 'isBlocked')
  .mockResolvedValue(false);
afterAll(() => {
  passwordBreach.mockRestore();
});

// Every letter the api sends, in order (UL-485 notices and the registration letters alike;
// tests pick theirs by recipient).
const mailbox = createMailbox();
const { letters } = mailbox;
const send = vi.spyOn(LogMailTransport.prototype, 'send');
afterAll(() => {
  send.mockRestore();
});
beforeEach(() => {
  mailbox.reset();
  send.mockImplementation(mailbox.capture);
});

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const password = 'two-factor-integration-passphrase';

async function api(path: string, init: RequestInit = {}, token?: string): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body) headers.set('content-type', 'application/json');
  if (token) headers.set('authorization', `Bearer ${token}`);
  return fetch(`${await stand.apps[0]!.getUrl()}${path}`, { ...init, headers });
}

function post(path: string, body: unknown, token?: string): Promise<Response> {
  return api(path, { method: 'POST', body: JSON.stringify(body) }, token);
}

function currentTotp(secret: string): string {
  const step = Math.floor(Date.now() / 1000 / 30);
  return totpAt(secret, step);
}

function wrongTotp(secret: string): string {
  const valid = new Set(
    [-1, 0, 1].map((offset) => totpAt(secret, Math.floor(Date.now() / 1000 / 30) + offset)),
  );
  for (let value = 0; value < 1_000_000; value += 1) {
    const candidate = String(value).padStart(6, '0');
    if (!valid.has(candidate)) return candidate;
  }
  throw new Error('unreachable');
}

async function registerAndConfirm(email: string): Promise<{ id: string; accessToken: string }> {
  const registration = await post('/api/auth/register', {
    name: 'Ada',
    email,
    password,
    confirmPassword: password,
  });
  expect(registration.status).toBe(201);
  const { id } = (await registration.json()) as { id: string };
  await stand.prisma.user.update({ where: { id }, data: { emailVerifiedAt: new Date() } });

  const login = await post('/api/auth/login', { email, password });
  expect(login.status).toBe(200);
  const { accessToken } = LoginResponseSchema.parse(await login.json());
  // UL-484: enabling 2FA needs a recent re-authentication of the session.
  expect((await post('/api/auth/reauth', { password }, accessToken)).status).toBe(200);
  return { id, accessToken };
}

describe('two-factor authentication API', () => {
  it('sets up TOTP, shows recovery codes once, requires the second factor and makes backup codes single-use', async () => {
    const email = `two-factor-${crypto.randomUUID()}@example.com`;
    const { id, accessToken } = await registerAndConfirm(email);
    const otherLogin = await post('/api/auth/login', { email, password });
    expect(otherLogin.status).toBe(200);
    const { accessToken: otherAccessToken } = LoginResponseSchema.parse(await otherLogin.json());

    const initial = TwoFactorStatusResponseSchema.parse(
      await (await api('/api/auth/two-factor', {}, accessToken)).json(),
    );
    expect(initial).toEqual({ enabled: false, recoveryCodesRemaining: 0 });

    const setupResponse = await post('/api/auth/two-factor/setup', {}, accessToken);
    expect(setupResponse.status).toBe(200);
    const setup = TwoFactorSetupStartResponseSchema.parse(await setupResponse.json());
    expect(setup.secret).toMatch(/^[A-Z2-9]{32}$/);
    expect(setup.otpauthUrl).toContain(`secret=${setup.secret}`);
    expect(setup.otpauthUrl).toContain(encodeURIComponent(email));

    const pending = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    // Versioned for the key it was sealed with: v2 is the current key of the test ring.
    expect(pending.totpSecretEncrypted).toMatch(/^v2:/);
    expect(pending.totpSecretEncrypted).not.toContain(setup.secret);
    expect(pending.totpPendingAt).toBeInstanceOf(Date);
    expect(pending.totpEnabledAt).toBeNull();

    const wrong = await post(
      '/api/auth/two-factor/confirm',
      { code: wrongTotp(setup.secret) },
      accessToken,
    );
    // The access token was accepted: a wrong code is a 403, so clients do not refresh and retry.
    expect(wrong.status).toBe(403);
    expect(((await wrong.json()) as { code?: string }).code).toBe('auth.two_factor_invalid');

    const confirm = await post(
      '/api/auth/two-factor/confirm',
      { code: currentTotp(setup.secret) },
      accessToken,
    );
    expect(confirm.status).toBe(200);
    const confirmed = TwoFactorSetupConfirmResponseSchema.parse(await confirm.json());
    expect(confirmed.recoveryCodes).toHaveLength(10);
    expect(new Set(confirmed.recoveryCodes).size).toBe(10);

    const enabled = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(enabled.totpEnabledAt).not.toBeNull();
    expect(enabled.totpPendingAt).toBeNull();
    expect(enabled.totpSecretEncrypted).not.toContain(setup.secret);
    expect(
      await stand.prisma.twoFactorBackupCode.count({ where: { userId: id, usedAt: null } }),
    ).toBe(10);
    const storedHash = await stand.prisma.twoFactorBackupCode.findFirstOrThrow({
      where: { userId: id },
    });
    for (const code of confirmed.recoveryCodes) expect(storedHash.codeHash).not.toContain(code);

    // Enabling 2FA ends other devices' sessions, but keeps the session that confirmed setup.
    expect((await api('/api/auth/two-factor', {}, otherAccessToken)).status).toBe(401);
    expect((await api('/api/auth/two-factor', {}, accessToken)).status).toBe(200);

    const challenged = await post('/api/auth/login', { email, password });
    expect(challenged.status).toBe(401);
    expect(challenged.headers.get('set-cookie')).toBeNull();
    const challenge = LoginTwoFactorRequiredResponseSchema.parse(await challenged.json());

    const badFactor = await post('/api/auth/login/two-factor', {
      ticket: challenge.twoFactorTicket,
      code: wrongTotp(setup.secret),
    });
    expect(badFactor.status).toBe(401);

    const backupCode = confirmed.recoveryCodes[0]!;
    const completed = await post('/api/auth/login/two-factor', {
      ticket: challenge.twoFactorTicket,
      code: backupCode,
    });
    expect(completed.status).toBe(200);
    LoginResponseSchema.parse(await completed.json());
    expect(completed.headers.get('set-cookie')).toMatch(/refresh_token=/);

    const reusedTicket = await post('/api/auth/login/two-factor', {
      ticket: challenge.twoFactorTicket,
      code: confirmed.recoveryCodes[1],
    });
    expect(reusedTicket.status).toBe(401);
    expect(((await reusedTicket.json()) as { code?: string }).code).toBe(
      'auth.two_factor_challenge_invalid',
    );

    const secondChallengeResponse = await post('/api/auth/login', { email, password });
    const secondChallenge = LoginTwoFactorRequiredResponseSchema.parse(
      await secondChallengeResponse.json(),
    );
    const reusedBackup = await post('/api/auth/login/two-factor', {
      ticket: secondChallenge.twoFactorTicket,
      code: backupCode,
    });
    expect(reusedBackup.status).toBe(401);
    expect(((await reusedBackup.json()) as { code?: string }).code).toBe('auth.two_factor_invalid');

    // A correct authenticator code is one-time in its time step: arrange the state a successful
    // use leaves behind, then present the same code again through a fresh login challenge.
    const replayStep = Math.floor(Date.now() / 1000 / 30);
    await stand.prisma.user.update({
      where: { id },
      data: { totpLastStep: BigInt(replayStep) },
    });
    const replayChallengeResponse = await post('/api/auth/login', { email, password });
    const replayChallenge = LoginTwoFactorRequiredResponseSchema.parse(
      await replayChallengeResponse.json(),
    );
    const replayed = await post('/api/auth/login/two-factor', {
      ticket: replayChallenge.twoFactorTicket,
      code: totpAt(setup.secret, replayStep),
    });
    expect(replayed.status).toBe(401);
  });

  it('expires an unconfirmed setup, clears its draft and accepts a fresh setup', async () => {
    const email = `two-factor-expired-setup-${crypto.randomUUID()}@example.com`;
    const { id, accessToken } = await registerAndConfirm(email);
    const firstSetup = TwoFactorSetupStartResponseSchema.parse(
      await (await post('/api/auth/two-factor/setup', {}, accessToken)).json(),
    );
    const pending = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(pending.totpPendingAt).toBeInstanceOf(Date);

    await stand.prisma.$executeRaw`
      UPDATE users
      SET totp_pending_at = totp_pending_at - INTERVAL '15 minutes 1 second'
      WHERE id = ${id}::uuid`;
    const expired = await post(
      '/api/auth/two-factor/confirm',
      { code: currentTotp(firstSetup.secret) },
      accessToken,
    );
    expect(expired.status).toBe(409);
    expect(((await expired.json()) as { code?: string }).code).toBe(
      'auth.two_factor_setup_expired',
    );

    const cleared = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(cleared.totpSecretEncrypted).toBeNull();
    expect(cleared.totpPendingAt).toBeNull();
    expect(cleared.totpEnabledAt).toBeNull();
    expect(cleared.totpLastStep).toBeNull();

    const restartedResponse = await post('/api/auth/two-factor/setup', {}, accessToken);
    expect(restartedResponse.status).toBe(200);
    const restarted = TwoFactorSetupStartResponseSchema.parse(await restartedResponse.json());
    expect(restarted.secret).not.toBe(firstSetup.secret);
    const pendingAgain = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(pendingAgain.totpSecretEncrypted).not.toBeNull();
    expect(pendingAgain.totpPendingAt).toBeInstanceOf(Date);

    const confirmed = await post(
      '/api/auth/two-factor/confirm',
      { code: currentTotp(restarted.secret) },
      accessToken,
    );
    expect(confirmed.status).toBe(200);
  });

  it('treats a pending setup without its timestamp as an expired pre-migration draft', async () => {
    const { id, accessToken } = await registerAndConfirm(
      `two-factor-legacy-pending-${crypto.randomUUID()}@example.com`,
    );
    const setup = TwoFactorSetupStartResponseSchema.parse(
      await (await post('/api/auth/two-factor/setup', {}, accessToken)).json(),
    );
    await stand.prisma.user.update({ where: { id }, data: { totpPendingAt: null } });

    const confirm = await post(
      '/api/auth/two-factor/confirm',
      { code: currentTotp(setup.secret) },
      accessToken,
    );
    expect(confirm.status).toBe(409);
    expect(((await confirm.json()) as { code?: string }).code).toBe(
      'auth.two_factor_setup_expired',
    );
    const cleared = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(cleared.totpSecretEncrypted).toBeNull();
    expect(cleared.totpPendingAt).toBeNull();
  });

  it('sweeps expired pending drafts when the next setup starts', async () => {
    const expiredUser = await registerAndConfirm(
      `two-factor-swept-${crypto.randomUUID()}@example.com`,
    );
    const sweeper = await registerAndConfirm(
      `two-factor-sweeper-${crypto.randomUUID()}@example.com`,
    );
    expect((await post('/api/auth/two-factor/setup', {}, expiredUser.accessToken)).status).toBe(
      200,
    );
    await stand.prisma.$executeRaw`
      UPDATE users
      SET totp_pending_at = totp_pending_at - INTERVAL '15 minutes 1 second'
      WHERE id = ${expiredUser.id}::uuid`;

    expect((await post('/api/auth/two-factor/setup', {}, sweeper.accessToken)).status).toBe(200);

    const swept = await stand.prisma.user.findUniqueOrThrow({ where: { id: expiredUser.id } });
    expect(swept.totpSecretEncrypted).toBeNull();
    expect(swept.totpPendingAt).toBeNull();
    const fresh = await stand.prisma.user.findUniqueOrThrow({ where: { id: sweeper.id } });
    expect(fresh.totpSecretEncrypted).not.toBeNull();
    expect(fresh.totpPendingAt).toBeInstanceOf(Date);
  });

  it('does not clear a restarted setup with the expired-draft cleanup of the old one', async () => {
    const { id, accessToken } = await registerAndConfirm(
      `two-factor-cleanup-race-${crypto.randomUUID()}@example.com`,
    );
    expect((await post('/api/auth/two-factor/setup', {}, accessToken)).status).toBe(200);
    const oldGeneration = await generationOf(id);
    await stand.prisma.$executeRaw`
      UPDATE users
      SET totp_pending_at = totp_pending_at - INTERVAL '15 minutes 1 second'
      WHERE id = ${id}::uuid`;

    // The user starts over while a cleanup of the draft it replaces is still in flight.
    expect((await post('/api/auth/two-factor/setup', {}, accessToken)).status).toBe(200);
    const restarted = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(restarted.totpGeneration).toBeGreaterThan(oldGeneration);

    const repository = stand.apps[0]!.get(TwoFactorRepository);
    await expect(repository.clearExpiredPendingSecret(id, oldGeneration)).resolves.toBe(false);
    const after = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(after.totpGeneration).toBe(restarted.totpGeneration);
    expect(after.totpSecretEncrypted).toBe(restarted.totpSecretEncrypted);
    expect(after.totpPendingAt).toEqual(restarted.totpPendingAt);
  });

  it('checks the deadline again in the enabling transaction', async () => {
    const { id, accessToken } = await registerAndConfirm(
      `two-factor-expired-under-lock-${crypto.randomUUID()}@example.com`,
    );
    expect((await post('/api/auth/two-factor/setup', {}, accessToken)).status).toBe(200);
    const generation = await generationOf(id);
    await stand.prisma.$executeRaw`
      UPDATE users
      SET totp_pending_at = totp_pending_at - INTERVAL '15 minutes 1 second'
      WHERE id = ${id}::uuid`;

    // The write of a confirmation that verified the code just before the deadline still finds the
    // expired timestamp under the user-row lock and cannot turn the draft on after it.
    const repository = stand.apps[0]!.get(TwoFactorRepository);
    await expect(repository.enable(id, generation, 1, [], crypto.randomUUID())).resolves.toEqual({
      status: 'expired',
    });
    const cleared = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(cleared.totpSecretEncrypted).toBeNull();
    expect(cleared.totpPendingAt).toBeNull();
    expect(cleared.totpEnabledAt).toBeNull();

    // A late write that arrives only after that cleanup still learns that the draft expired,
    // rather than the less precise "setup is gone" conflict.
    await expect(repository.enable(id, generation, 1, [], crypto.randomUUID())).resolves.toEqual({
      status: 'expired',
    });
  });

  it('limits wrong second-factor codes and does not let password challenges reset the limit', async () => {
    const email = `two-factor-throttle-${crypto.randomUUID()}@example.com`;
    const { accessToken } = await registerAndConfirm(email);
    const setup = TwoFactorSetupStartResponseSchema.parse(
      await (await post('/api/auth/two-factor/setup', {}, accessToken)).json(),
    );
    await post('/api/auth/two-factor/confirm', { code: currentTotp(setup.secret) }, accessToken);

    // A challenge from before the limit: if the wrong guesses had not limited the account,
    // this correct code would still sign in within the ticket's five minutes.
    const initialChallenge = LoginTwoFactorRequiredResponseSchema.parse(
      await (await post('/api/auth/login', { email, password })).json(),
    );

    for (let attempt = 0; attempt < 5; attempt += 1) {
      // Knowing the password starts another challenge, but must not clear the failures of the
      // second-factor step. Otherwise the correct password would be a throttle reset button.
      const challenge = LoginTwoFactorRequiredResponseSchema.parse(
        await (await post('/api/auth/login', { email, password })).json(),
      );
      const wrong = await post('/api/auth/login/two-factor', {
        ticket: challenge.twoFactorTicket,
        code: wrongTotp(setup.secret),
      });
      expect(wrong.status).toBe(401);
    }

    const limited = await post('/api/auth/login/two-factor', {
      ticket: initialChallenge.twoFactorTicket,
      code: currentTotp(setup.secret),
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(((await limited.json()) as { code?: string }).code).toBe('auth.too_many_login_attempts');
  });

  it('rejects setup for an account without a password', async () => {
    const user = await registerAndConfirm(
      `two-factor-passwordless-${crypto.randomUUID()}@example.com`,
    );
    await stand.prisma.user.update({ where: { id: user.id }, data: { passwordHash: '!' } });

    const response = await post('/api/auth/two-factor/setup', {}, user.accessToken);
    expect(response.status).toBe(409);
    expect(((await response.json()) as { code?: string }).code).toBe(
      'auth.two_factor_password_required',
    );
  });

  it('limits wrong authenticator codes while setup is being confirmed', async () => {
    const email = `two-factor-setup-throttle-${crypto.randomUUID()}@example.com`;
    const { accessToken } = await registerAndConfirm(email);
    const setup = TwoFactorSetupStartResponseSchema.parse(
      await (await post('/api/auth/two-factor/setup', {}, accessToken)).json(),
    );

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrong = await post(
        '/api/auth/two-factor/confirm',
        { code: wrongTotp(setup.secret) },
        accessToken,
      );
      expect(wrong.status).toBe(403);
    }

    const limited = await post(
      '/api/auth/two-factor/confirm',
      { code: currentTotp(setup.secret) },
      accessToken,
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(((await limited.json()) as { code?: string }).code).toBe(
      'auth.too_many_two_factor_attempts',
    );
  });

  it('limits password and factor attempts of recovery-code management', async () => {
    const email = `two-factor-manage-throttle-${crypto.randomUUID()}@example.com`;
    const { accessToken } = await registerAndConfirm(email);
    const setup = TwoFactorSetupStartResponseSchema.parse(
      await (await post('/api/auth/two-factor/setup', {}, accessToken)).json(),
    );
    await post('/api/auth/two-factor/confirm', { code: currentTotp(setup.secret) }, accessToken);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrong = await post(
        '/api/auth/two-factor/recovery-codes',
        { password: 'wrong-password', code: currentTotp(setup.secret) },
        accessToken,
      );
      expect(wrong.status).toBe(403);
    }

    const limited = await post(
      '/api/auth/two-factor/recovery-codes',
      { password, code: currentTotp(setup.secret) },
      accessToken,
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(((await limited.json()) as { code?: string }).code).toBe(
      'auth.too_many_two_factor_attempts',
    );
  });

  it('requires password and a factor to regenerate codes or disable, and invalidates replaced codes', async () => {
    const email = `two-factor-manage-${crypto.randomUUID()}@example.com`;
    const { accessToken } = await registerAndConfirm(email);
    const setup = TwoFactorSetupStartResponseSchema.parse(
      await (await post('/api/auth/two-factor/setup', {}, accessToken)).json(),
    );
    const confirmed = TwoFactorSetupConfirmResponseSchema.parse(
      await (
        await post('/api/auth/two-factor/confirm', { code: currentTotp(setup.secret) }, accessToken)
      ).json(),
    );

    const wrongPassword = await post(
      '/api/auth/two-factor/recovery-codes',
      { password: 'wrong-password', code: confirmed.recoveryCodes[0] },
      accessToken,
    );
    expect(wrongPassword.status).toBe(403);
    expect(((await wrongPassword.json()) as { code?: string }).code).toBe(
      'auth.invalid_credentials',
    );

    const regeneratedResponse = await post(
      '/api/auth/two-factor/recovery-codes',
      { password, code: confirmed.recoveryCodes[0] },
      accessToken,
    );
    expect(regeneratedResponse.status).toBe(200);
    const regenerated = TwoFactorSetupConfirmResponseSchema.parse(await regeneratedResponse.json());
    expect(regenerated.recoveryCodes).toHaveLength(10);
    expect(regenerated.recoveryCodes).not.toContain(confirmed.recoveryCodes[1]);

    const oldCodeChallenge = await post('/api/auth/login', { email, password });
    const challenge = LoginTwoFactorRequiredResponseSchema.parse(await oldCodeChallenge.json());
    const oldCode = await post('/api/auth/login/two-factor', {
      ticket: challenge.twoFactorTicket,
      code: confirmed.recoveryCodes[1],
    });
    expect(oldCode.status).toBe(401);

    const wrongFactor = await post(
      '/api/auth/two-factor/disable',
      { password, code: confirmed.recoveryCodes[1] },
      accessToken,
    );
    expect(wrongFactor.status).toBe(403);
    expect(((await wrongFactor.json()) as { code?: string }).code).toBe('auth.two_factor_invalid');

    const disabled = await post(
      '/api/auth/two-factor/disable',
      { password, code: regenerated.recoveryCodes[0] },
      accessToken,
    );
    expect(disabled.status).toBe(200);
    const status = TwoFactorStatusResponseSchema.parse(
      await (await api('/api/auth/two-factor', {}, accessToken)).json(),
    );
    expect(status).toEqual({ enabled: false, recoveryCodesRemaining: 0 });

    const passwordOnly = await post('/api/auth/login', { email, password });
    expect(passwordOnly.status).toBe(200);
  });

  async function enableTwoFactor(
    accessToken: string,
  ): Promise<{ secret: string; recoveryCodes: string[] }> {
    const setup = TwoFactorSetupStartResponseSchema.parse(
      await (await post('/api/auth/two-factor/setup', {}, accessToken)).json(),
    );
    const confirm = await post(
      '/api/auth/two-factor/confirm',
      { code: currentTotp(setup.secret) },
      accessToken,
    );
    expect(confirm.status).toBe(200);
    const { recoveryCodes } = TwoFactorSetupConfirmResponseSchema.parse(await confirm.json());
    return { secret: setup.secret, recoveryCodes };
  }

  async function generationOf(id: string): Promise<number> {
    const { totpGeneration } = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    return totpGeneration;
  }

  async function ciphertextOf(id: string): Promise<string> {
    const row = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(row.totpSecretEncrypted).not.toBeNull();
    return row.totpSecretEncrypted!;
  }

  it('does not turn an enabled setting back into a pending one when a late setup write lands', async () => {
    const { id, accessToken } = await registerAndConfirm(
      `two-factor-late-setup-${crypto.randomUUID()}@example.com`,
    );
    await enableTwoFactor(accessToken);
    const enabled = await stand.prisma.user.findUniqueOrThrow({ where: { id } });

    // A setup request that read "disabled" before the confirmation committed writes only now.
    const repository = stand.apps[0]!.get(TwoFactorRepository);
    await expect(repository.savePendingSecret(id, 'v1:late.pending.secret')).resolves.toBe(false);

    const after = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(after.totpEnabledAt).toEqual(enabled.totpEnabledAt);
    expect(after.totpSecretEncrypted).toBe(enabled.totpSecretEncrypted);
  });

  it('binds disabling, code regeneration and the login session to the verified setting', async () => {
    const email = `two-factor-stale-setting-${crypto.randomUUID()}@example.com`;
    const { id, accessToken } = await registerAndConfirm(email);
    const first = await enableTwoFactor(accessToken);
    const staleCiphertext = await ciphertextOf(id);
    const staleGeneration = await generationOf(id);
    const user = await stand.prisma.user.findUniqueOrThrow({ where: { id } });

    // Setting A is disabled and setting B enabled while requests that verified A are in flight.
    const disabled = await post(
      '/api/auth/two-factor/disable',
      { password, code: first.recoveryCodes[0] },
      accessToken,
    );
    expect(disabled.status).toBe(200);
    const second = await enableTwoFactor(accessToken);
    const currentCiphertext = await ciphertextOf(id);
    expect(currentCiphertext).not.toBe(staleCiphertext);
    const currentGeneration = await generationOf(id);
    expect(currentGeneration).toBeGreaterThan(staleGeneration);

    const repository = stand.apps[0]!.get(TwoFactorRepository);
    await expect(repository.replaceBackupCodes(id, staleGeneration, ['stale-hash'])).resolves.toBe(
      false,
    );
    await expect(repository.disable(id, staleGeneration)).resolves.toBe('changed');

    const sessions = stand.apps[0]!.get(SessionRepository);
    const sessionData = {
      id: crypto.randomUUID(),
      userId: id,
      browser: null,
      os: null,
      refreshTokenHash: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    };
    await expect(
      sessions.createIfPasswordUnchanged(
        sessionData,
        user.passwordHash,
        undefined,
        staleGeneration,
      ),
    ).resolves.toBe(false);
    expect(await stand.prisma.session.count({ where: { id: sessionData.id } })).toBe(0);

    // Setting B, its recovery codes and the login against it are untouched.
    const after = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(after.totpEnabledAt).not.toBeNull();
    expect(after.totpSecretEncrypted).toBe(currentCiphertext);
    expect(
      await stand.prisma.twoFactorBackupCode.count({ where: { userId: id, usedAt: null } }),
    ).toBe(10);
    const challenge = LoginTwoFactorRequiredResponseSchema.parse(
      await (await post('/api/auth/login', { email, password })).json(),
    );
    const completed = await post('/api/auth/login/two-factor', {
      ticket: challenge.twoFactorTicket,
      code: second.recoveryCodes[0],
    });
    expect(completed.status).toBe(200);

    // The verified setting itself still works through the same writes.
    await expect(
      sessions.createIfPasswordUnchanged(
        { ...sessionData, id: crypto.randomUUID(), refreshTokenHash: crypto.randomUUID() },
        user.passwordHash,
        undefined,
        currentGeneration,
      ),
    ).resolves.toBe(true);
    await expect(repository.disable(id, currentGeneration)).resolves.toBe('disabled');
  });

  it('accepts recovery codes hashed under v1 while that key remains in the ring', async () => {
    const email = `two-factor-rotated-backup-${crypto.randomUUID()}@example.com`;
    const { id } = await registerAndConfirm(email);
    const keyRing = parseTwoFactorKeyRing(process.env.TWO_FACTOR_ENCRYPTION_KEYS ?? '');
    expect(keyRing?.currentVersion).toBe('v2');
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    await stand.prisma.user.update({
      where: { id },
      data: {
        totpSecretEncrypted: encryptTotpSecret(secret, keyRing!),
        totpEnabledAt: new Date(),
        totpLastStep: null,
      },
    });

    const versionedCode = 'ABCD-EFGH';
    const legacyCode = 'JKLM-NPQR';
    const versionedV1Hash = backupCodeHash(id, versionedCode, keyRing!, 'v1');
    const legacyV1Hash = backupCodeHash(id, legacyCode, keyRing!, 'v1').slice(3);
    await stand.prisma.twoFactorBackupCode.createMany({
      data: [
        { userId: id, codeHash: versionedV1Hash },
        // Before UL-482 the same v1 HMAC was stored without its version prefix.
        { userId: id, codeHash: legacyV1Hash },
      ],
    });

    for (const code of [versionedCode, legacyCode]) {
      const challenge = LoginTwoFactorRequiredResponseSchema.parse(
        await (await post('/api/auth/login', { email, password })).json(),
      );
      const completed = await post('/api/auth/login/two-factor', {
        ticket: challenge.twoFactorTicket,
        code,
      });
      expect(completed.status).toBe(200);
    }
    expect(
      await stand.prisma.twoFactorBackupCode.count({ where: { userId: id, usedAt: null } }),
    ).toBe(0);
  });

  it('reads a v1 ciphertext with the rotated ring and re-encrypts it to the current key', async () => {
    const email = `two-factor-rotation-${crypto.randomUUID()}@example.com`;
    const { id } = await registerAndConfirm(email);
    const keyRing = parseTwoFactorKeyRing(process.env.TWO_FACTOR_ENCRYPTION_KEYS ?? '');
    expect(keyRing?.currentVersion).toBe('v2');
    const v1Key = keyRing?.keys.get('v1');
    expect(v1Key).toBeDefined();
    const legacyRing = { currentVersion: 'v1', keys: new Map([['v1', v1Key!]]) };
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    const legacyCiphertext = encryptTotpSecret(secret, legacyRing);
    expect(legacyCiphertext).toMatch(/^v1:/);
    await stand.prisma.user.update({
      where: { id },
      data: {
        totpSecretEncrypted: legacyCiphertext,
        totpEnabledAt: new Date(),
        totpLastStep: null,
      },
    });
    // An Apple refresh token sealed under the same old key (UL-522) moves with the rotation too.
    const appleToken = await stand.prisma.appleRefreshToken.create({
      data: {
        userId: id,
        providerAccountId: `apple-${id}`,
        clientId: 'app.example.ios',
        tokenEncrypted: encryptAppleToken('apple-refresh-token', legacyRing),
      },
    });

    // The API still signs the user in while their authenticator secret is sealed with the old key.
    const firstChallenge = LoginTwoFactorRequiredResponseSchema.parse(
      await (await post('/api/auth/login', { email, password })).json(),
    );
    const oldKeyLogin = await post('/api/auth/login/two-factor', {
      ticket: firstChallenge.twoFactorTicket,
      code: currentTotp(secret),
    });
    expect(oldKeyLogin.status).toBe(200);

    const migrated = await reencryptTwoFactorSecrets(
      new TwoFactorKeyRotationRepository(stand.prisma as never),
      keyRing!,
    );
    expect(migrated).toMatchObject({
      total: 1,
      alreadyCurrent: 0,
      reencrypted: 1,
      conflicts: 0,
      failed: 0,
    });
    const rotated = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(rotated.totpSecretEncrypted).toMatch(/^v2:/);
    expect(decryptTotpSecret(rotated.totpSecretEncrypted!, keyRing!)).toBe(secret);
    expect(migrated.appleTokens.failed).toBe(0);
    const rotatedApple = await stand.prisma.appleRefreshToken.findUniqueOrThrow({
      where: { id: appleToken.id },
    });
    expect(rotatedApple.tokenEncrypted).toMatch(/^v2:/);
    expect(decryptAppleToken(rotatedApple.tokenEncrypted, keyRing!)).toBe('apple-refresh-token');

    // A second run changes nothing: the command is idempotent.
    const rerun = await reencryptTwoFactorSecrets(
      new TwoFactorKeyRotationRepository(stand.prisma as never),
      keyRing!,
    );
    expect(rerun).toMatchObject({
      total: 1,
      alreadyCurrent: 1,
      reencrypted: 0,
      conflicts: 0,
      failed: 0,
      appleTokens: { reencrypted: 0, conflicts: 0, failed: 0 },
    });

    // The rotated ciphertext is the one the login path reads now. Reset only the replay marker:
    // the first login legitimately consumed this time step.
    await stand.prisma.user.update({ where: { id }, data: { totpLastStep: null } });
    const secondChallenge = LoginTwoFactorRequiredResponseSchema.parse(
      await (await post('/api/auth/login', { email, password })).json(),
    );
    const rotatedLogin = await post('/api/auth/login/two-factor', {
      ticket: secondChallenge.twoFactorTicket,
      code: currentTotp(secret),
    });
    expect(rotatedLogin.status).toBe(200);
  });

  it('rotates a DRAFT recovery token from v1 to v2 and enforces CAS (UL-486)', async () => {
    const email = `two-factor-draft-rotation-${crypto.randomUUID()}@example.com`;
    const { id } = await registerAndConfirm(email);
    const keyRing = parseTwoFactorKeyRing(process.env.TWO_FACTOR_ENCRYPTION_KEYS ?? '');
    expect(keyRing?.currentVersion).toBe('v2');
    const v1Key = keyRing?.keys.get('v1');
    expect(v1Key).toBeDefined();
    const legacyRing = { currentVersion: 'v1', keys: new Map([['v1', v1Key!]]) };
    const rotation = new TwoFactorKeyRotationRepository(stand.prisma as never);

    const draftToken = `draft-cancel-token-${crypto.randomUUID()}`;
    const legacyCiphertext = encryptRecoveryDraftToken(draftToken, legacyRing);
    expect(legacyCiphertext).toMatch(/^v1:/);
    const draft = await stand.prisma.twoFactorRecovery.create({
      data: {
        userId: id,
        cancelTokenHash: hashRecoveryCancelToken(draftToken),
        draftTokenEncrypted: legacyCiphertext,
        totpGeneration: 1,
        status: 'DRAFT',
        executeAt: new Date(Date.now() + 60_000),
      },
    });

    const migrated = await reencryptTwoFactorSecrets(rotation, keyRing!);
    expect(migrated.recoveryDraftTokens).toEqual({
      total: 1,
      alreadyCurrent: 0,
      reencrypted: 1,
      conflicts: 0,
      failed: 0,
    });
    const rotated = await stand.prisma.twoFactorRecovery.findUniqueOrThrow({
      where: { id: draft.id },
    });
    expect(rotated.draftTokenEncrypted).toMatch(/^v2:/);
    expect(decryptRecoveryDraftToken(rotated.draftTokenEncrypted!, keyRing!)).toBe(draftToken);

    // A second run changes nothing: the draft token is already on the current key.
    const rerun = await reencryptTwoFactorSecrets(rotation, keyRing!);
    expect(rerun.recoveryDraftTokens).toEqual({
      total: 1,
      alreadyCurrent: 1,
      reencrypted: 0,
      conflicts: 0,
      failed: 0,
    });
    const afterRerun = await stand.prisma.twoFactorRecovery.findUniqueOrThrow({
      where: { id: draft.id },
    });
    expect(afterRerun.draftTokenEncrypted).toBe(rotated.draftTokenEncrypted);

    // When a DRAFT row leaves DRAFT between read and write, the CAS update refuses and keeps null.
    const casToken = `draft-cas-token-${crypto.randomUUID()}`;
    const casCiphertext = encryptRecoveryDraftToken(casToken, legacyRing);
    const casDraft = await stand.prisma.twoFactorRecovery.create({
      data: {
        userId: id,
        cancelTokenHash: hashRecoveryCancelToken(casToken),
        draftTokenEncrypted: casCiphertext,
        totpGeneration: 1,
        status: 'DRAFT',
        executeAt: new Date(Date.now() + 60_000),
      },
    });
    const listed = await rotation.listRecoveryDraftTokens(null, 500);
    const casRow = listed.find((row) => row.id === casDraft.id);
    expect(casRow?.draftTokenEncrypted).toBe(casCiphertext);
    if (!casRow?.draftTokenEncrypted) throw new Error('Expected DRAFT row');

    await stand.prisma.twoFactorRecovery.update({
      where: { id: casDraft.id },
      data: { status: 'PENDING', activatedAt: new Date(), draftTokenEncrypted: null },
    });

    const updated = await rotation.updateRecoveryDraftTokenIfUnchanged(
      casDraft.id,
      casRow.draftTokenEncrypted,
      encryptRecoveryDraftToken(casToken, keyRing!),
    );
    expect(updated).toBe(false);
    const afterConflict = await stand.prisma.twoFactorRecovery.findUniqueOrThrow({
      where: { id: casDraft.id },
    });
    expect(afterConflict.status).toBe('PENDING');
    expect(afterConflict.draftTokenEncrypted).toBeNull();
  });

  it('keeps in-flight sign-ins and settings changes valid across a re-encryption', async () => {
    const email = `two-factor-reencrypt-inflight-${crypto.randomUUID()}@example.com`;
    const { id, accessToken } = await registerAndConfirm(email);
    const { recoveryCodes } = await enableTwoFactor(accessToken);
    const keyRing = parseTwoFactorKeyRing(process.env.TWO_FACTOR_ENCRYPTION_KEYS ?? '');
    // The same two keys with v1 first: re-encrypting under it changes every ciphertext.
    const rekeyed = { currentVersion: 'v1', keys: keyRing!.keys };
    const rotation = new TwoFactorKeyRotationRepository(stand.prisma as never);

    // Login step 1, then the re-encryption, then step 2.
    const challenge = LoginTwoFactorRequiredResponseSchema.parse(
      await (await post('/api/auth/login', { email, password })).json(),
    );
    const before = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(await reencryptTwoFactorSecrets(rotation, rekeyed)).toMatchObject({
      reencrypted: 1,
      failed: 0,
    });
    const after = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(after.totpSecretEncrypted).toMatch(/^v1:/);
    expect(after.totpSecretEncrypted).not.toBe(before.totpSecretEncrypted);
    expect(after.totpGeneration).toBe(before.totpGeneration);
    // A recovery code: setup's confirmation already spent this time step's TOTP code.
    const completed = await post('/api/auth/login/two-factor', {
      ticket: challenge.twoFactorTicket,
      code: recoveryCodes[0],
    });
    expect(completed.status).toBe(200);

    // A factor verified against the setting before the re-encryption still binds every write
    // that lands after it: the session, the recovery-code replacement and the disable.
    const sessionData = {
      id: crypto.randomUUID(),
      userId: id,
      browser: null,
      os: null,
      refreshTokenHash: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    };
    await expect(
      stand.apps[0]!.get(SessionRepository).createIfPasswordUnchanged(
        sessionData,
        before.passwordHash,
        undefined,
        before.totpGeneration,
      ),
    ).resolves.toBe(true);
    const repository = stand.apps[0]!.get(TwoFactorRepository);
    await expect(
      repository.replaceBackupCodes(id, before.totpGeneration, ['rotated-hash']),
    ).resolves.toBe(true);
    await expect(repository.disable(id, before.totpGeneration)).resolves.toBe('disabled');
  });

  it('confirms a setup started before a re-encryption', async () => {
    const { id, accessToken } = await registerAndConfirm(
      `two-factor-reencrypt-pending-${crypto.randomUUID()}@example.com`,
    );
    const setup = TwoFactorSetupStartResponseSchema.parse(
      await (await post('/api/auth/two-factor/setup', {}, accessToken)).json(),
    );
    const keyRing = parseTwoFactorKeyRing(process.env.TWO_FACTOR_ENCRYPTION_KEYS ?? '');
    await reencryptTwoFactorSecrets(new TwoFactorKeyRotationRepository(stand.prisma as never), {
      currentVersion: 'v1',
      keys: keyRing!.keys,
    });
    expect(await ciphertextOf(id)).toMatch(/^v1:/);
    const confirm = await post(
      '/api/auth/two-factor/confirm',
      { code: currentTotp(setup.secret) },
      accessToken,
    );
    expect(confirm.status).toBe(200);
  });

  it('clears two-factor state at the first email-link proof of a never-confirmed account', async () => {
    const email = `two-factor-claim-${crypto.randomUUID()}@example.com`;
    const { id, accessToken } = await registerAndConfirm(email);
    await enableTwoFactor(accessToken);
    // A live login challenge, so the sweep has one to remove.
    expect((await post('/api/auth/login', { email, password })).status).toBe(401);
    expect(await stand.prisma.twoFactorLoginChallenge.count({ where: { userId: id } })).toBe(1);
    await stand.prisma.user.update({ where: { id }, data: { emailVerifiedAt: null } });

    await expect(
      stand.prisma.$transaction((tx) => claimEmailOwnership(tx as never, id)),
    ).resolves.toBe(true);

    const after = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(after.passwordHash).toBe('!');
    expect(after.totpEnabledAt).toBeNull();
    expect(after.totpPendingAt).toBeNull();
    expect(after.totpSecretEncrypted).toBeNull();
    expect(after.totpLastStep).toBeNull();
    expect(await stand.prisma.twoFactorBackupCode.count({ where: { userId: id } })).toBe(0);
    expect(await stand.prisma.twoFactorLoginChallenge.count({ where: { userId: id } })).toBe(0);
  });

  it('refuses to confirm a pending setup that the first email-link proof cleared', async () => {
    const { id, accessToken } = await registerAndConfirm(
      `two-factor-claim-pending-${crypto.randomUUID()}@example.com`,
    );
    expect((await post('/api/auth/two-factor/setup', {}, accessToken)).status).toBe(200);
    const pendingGeneration = await generationOf(id);
    await stand.prisma.user.update({ where: { id }, data: { emailVerifiedAt: null } });
    await stand.prisma.$transaction((tx) => claimEmailOwnership(tx as never, id));

    // A confirmation that verified the pending secret before the claim writes only now.
    const repository = stand.apps[0]!.get(TwoFactorRepository);
    await expect(
      repository.enable(id, pendingGeneration, 1, [], crypto.randomUUID()),
    ).resolves.toEqual({ status: 'changed' });
    const after = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
    expect(after.totpEnabledAt).toBeNull();
    expect(after.totpPendingAt).toBeNull();
    expect(after.totpSecretEncrypted).toBeNull();
  });

  /** The notice letter of one kind sent to the address (it is mailed after the answer). */
  async function noticeLetter(email: string, kind: string): Promise<MailMessage> {
    return mailbox.waitForLetter(
      (letter) =>
        letter.to === email && letter.idempotencyKey?.startsWith(`two-factor-${kind}/`) === true,
      `the two-factor-${kind} notice`,
    );
  }

  async function loginWithUserAgent(email: string, userAgent: string): Promise<string> {
    const login = await api('/api/auth/login', {
      method: 'POST',
      headers: { 'user-agent': userAgent },
      body: JSON.stringify({ email, password }),
    });
    expect(login.status).toBe(200);
    const { accessToken } = LoginResponseSchema.parse(await login.json());
    // UL-484: enabling 2FA needs a recent re-authentication of the session.
    expect((await post('/api/auth/reauth', { password }, accessToken)).status).toBe(200);
    return accessToken;
  }

  it(
    'mails the owner after enabling, reissuing recovery codes and disabling (UL-485)',
    async () => {
      const email = `two-factor-notice-${crypto.randomUUID()}@example.com`;
      await registerAndConfirm(email);
      // The session the operations run from, with a browser the letter can name.
      const accessToken = await loginWithUserAgent(
        email,
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
          'Chrome/120.0.0.0 Safari/537.36',
      );

      const setup = TwoFactorSetupStartResponseSchema.parse(
        await (await post('/api/auth/two-factor/setup', {}, accessToken)).json(),
      );
      const confirm = await post(
        '/api/auth/two-factor/confirm',
        { code: currentTotp(setup.secret) },
        accessToken,
      );
      expect(confirm.status).toBe(200);
      const confirmed = TwoFactorSetupConfirmResponseSchema.parse(await confirm.json());

      const enabledLetter = await noticeLetter(email, 'enabled');
      expect(enabledLetter.subject).toContain('Two-factor authentication enabled');
      expect(enabledLetter.text).toContain('Chrome 120, Windows 10.0');
      expect(enabledLetter.text).toContain('UTC');
      expect(enabledLetter.text).toContain('/settings/security');
      // Notices carry no secrets: neither the TOTP secret nor any recovery code.
      expect(enabledLetter.text).not.toContain(setup.secret);
      for (const code of confirmed.recoveryCodes) {
        expect(enabledLetter.text).not.toContain(code);
        expect(enabledLetter.html).not.toContain(code);
      }

      const reissued = await post(
        '/api/auth/two-factor/recovery-codes',
        { password, code: confirmed.recoveryCodes[0] },
        accessToken,
      );
      expect(reissued.status).toBe(200);
      const regenerated = TwoFactorSetupConfirmResponseSchema.parse(await reissued.json());

      const reissuedLetter = await noticeLetter(email, 'recovery-codes-reissued');
      expect(reissuedLetter.subject).toContain('Recovery codes reissued');
      expect(reissuedLetter.text).toContain('/settings/security');
      for (const code of regenerated.recoveryCodes) {
        expect(reissuedLetter.text).not.toContain(code);
      }

      const disabled = await post(
        '/api/auth/two-factor/disable',
        { password, code: regenerated.recoveryCodes[0] },
        accessToken,
      );
      expect(disabled.status).toBe(200);

      const disabledLetter = await noticeLetter(email, 'disabled');
      expect(disabledLetter.subject).toContain('Two-factor authentication disabled');
      expect(disabledLetter.text).toContain('Chrome 120, Windows 10.0');
      expect(disabledLetter.html).toContain('/settings/security');
    },
    caseTimeout(3),
  );

  it('writes the notice in the account language (UL-485)', async () => {
    const email = `two-factor-notice-ru-${crypto.randomUUID()}@example.com`;
    const { id, accessToken } = await registerAndConfirm(email);
    await stand.prisma.user.update({ where: { id }, data: { locale: 'ru' } });

    const setup = TwoFactorSetupStartResponseSchema.parse(
      await (await post('/api/auth/two-factor/setup', {}, accessToken)).json(),
    );
    expect(
      (await post('/api/auth/two-factor/confirm', { code: currentTotp(setup.secret) }, accessToken))
        .status,
    ).toBe(200);

    const letter = await noticeLetter(email, 'enabled');
    expect(letter.subject).toContain('Двухфакторная аутентификация включена');
    expect(letter.html).toContain('lang="ru"');
  });

  it('still answers 200 when the notice letter cannot be sent (UL-485)', async () => {
    const email = `two-factor-notice-down-${crypto.randomUUID()}@example.com`;
    const { accessToken } = await registerAndConfirm(email);
    const { recoveryCodes } = await enableTwoFactor(accessToken);

    // The transport is down for everything from now on (beforeEach restores captureLetters).
    send.mockImplementation(() => Promise.reject(new Error('transport down')));

    const disabled = await post(
      '/api/auth/two-factor/disable',
      { password, code: recoveryCodes[0] },
      accessToken,
    );
    expect(disabled.status).toBe(200);
    expect(
      TwoFactorStatusResponseSchema.parse(
        await (await api('/api/auth/two-factor', {}, accessToken)).json(),
      ),
    ).toEqual({ enabled: false, recoveryCodesRemaining: 0 });

    // Nothing reached the transport, so no disabled notice is in the outbox even after a wait.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(
      letters.filter(
        (letter) =>
          letter.to === email && letter.idempotencyKey?.startsWith('two-factor-disabled/'),
      ),
    ).toHaveLength(0);
  });

  async function startRecovery(email: string): Promise<{
    userId: string;
    ticket: string;
    recoveryId: string;
    cancelToken: string;
  }> {
    const { id, accessToken } = await registerAndConfirm(email);
    await enableTwoFactor(accessToken);
    const challenged = await post('/api/auth/login', { email, password });
    expect(challenged.status).toBe(401);
    const challenge = LoginTwoFactorRequiredResponseSchema.parse(await challenged.json());

    const requested = await post('/api/auth/login/two-factor/recovery', {
      ticket: challenge.twoFactorTicket,
    });
    expect(requested.status).toBe(200);
    const { executeAt } = (await requested.json()) as { executeAt: string };
    expect(Date.parse(executeAt)).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);

    const started = await mailbox.waitForLetter(
      (letter) =>
        letter.to === email &&
        letter.idempotencyKey?.startsWith('two-factor-recovery-started/') === true,
      'the two-factor recovery start letter',
    );
    expect(started.subject).toContain('Two-factor recovery requested');
    expect(started.text).toContain('Cancel recovery');
    const token = /\/login\/two-factor\/recovery\/cancel#(\S+)/.exec(started.text)?.[1];
    expect(token).toBeTruthy();
    const recovery = await stand.prisma.twoFactorRecovery.findFirstOrThrow({
      where: { userId: id, status: 'PENDING' },
    });
    return {
      userId: id,
      ticket: challenge.twoFactorTicket,
      recoveryId: recovery.id,
      cancelToken: token!,
    };
  }

  async function makeDue(recoveryId: string): Promise<void> {
    await stand.prisma.twoFactorRecovery.update({
      where: { id: recoveryId },
      data: { executeAt: new Date(Date.now() - 1000) },
    });
  }

  it(
    'completes delayed recovery: disables 2FA, ends every session, mails completion and audits it (UL-486)',
    async () => {
      const email = `two-factor-recovery-${crypto.randomUUID()}@example.com`;
      const { userId, recoveryId } = await startRecovery(email);
      await makeDue(recoveryId);

      const service = stand.apps[0]!.get(TwoFactorRecoveryService);
      await expect(service.complete(recoveryId)).resolves.toBe('completed');

      const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
      expect(user.totpEnabledAt).toBeNull();
      expect(user.totpPendingAt).toBeNull();
      expect(user.totpSecretEncrypted).toBeNull();
      expect(await stand.prisma.twoFactorBackupCode.count({ where: { userId } })).toBe(0);
      expect(
        await stand.prisma.twoFactorLoginChallenge.count({
          where: { userId, consumedAt: null },
        }),
      ).toBe(0);
      expect(await stand.prisma.session.count({ where: { userId, revokedAt: null } })).toBe(0);
      expect(
        (await stand.prisma.twoFactorRecovery.findUniqueOrThrow({ where: { id: recoveryId } }))
          .status,
      ).toBe('COMPLETED');

      // The security letter is not a direct after-commit send: it committed as an outbox row with
      // the recovery, so a worker or mail outage cannot lose it silently.
      const outboxRow = await stand.prisma.outbox.findFirstOrThrow({
        where: { type: 'two_factor.recovery_completed', processedAt: null },
      });
      const mailPayload = TwoFactorRecoveryCompletedPayloadSchema.parse(outboxRow.payload);
      expect(mailPayload).toMatchObject({ recoveryId, email });
      expect(Date.parse(mailPayload.executeAt)).toBeGreaterThan(0);
      await expect(service.sendCompletionLetter(mailPayload)).resolves.toBe(true);

      const completedLetter = await mailbox.waitForLetter(
        (letter) =>
          letter.to === email &&
          letter.idempotencyKey === `two-factor-recovery-completed/${recoveryId}`,
        'the recovery completion letter',
      );
      expect(completedLetter.subject).toContain('Two-factor authentication disabled');
      expect(completedLetter.text).toContain('every session');

      const auditActions = await stand.prisma.auditLog.findMany({
        where: { targetId: recoveryId },
        select: { action: true },
      });
      expect(auditActions.map(({ action }) => action)).toEqual(
        expect.arrayContaining(['two_factor.recovery_requested', 'two_factor.recovery_completed']),
      );

      // The account is recoverable with the first factor again: no second-factor challenge remains.
      const login = await post('/api/auth/login', { email, password });
      expect(login.status).toBe(200);
    },
    caseTimeout(3),
  );

  it('cancels recovery through the letter token, idempotently (UL-486)', async () => {
    const email = `two-factor-recovery-cancel-${crypto.randomUUID()}@example.com`;
    const { userId, recoveryId, cancelToken } = await startRecovery(email);

    const cancelled = await post('/api/auth/login/two-factor/recovery/cancel', {
      token: cancelToken,
    });
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({ outcome: 'cancelled' });
    const repeated = await post('/api/auth/login/two-factor/recovery/cancel', {
      token: cancelToken,
    });
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toEqual({ outcome: 'already_cancelled' });

    await makeDue(recoveryId);
    const service = stand.apps[0]!.get(TwoFactorRecoveryService);
    await expect(service.complete(recoveryId)).resolves.toBe('skipped');
    const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.totpEnabledAt).not.toBeNull();
  });

  it('supersedes an older request and refuses completion for a platform admin (UL-486)', async () => {
    const email = `two-factor-recovery-admin-${crypto.randomUUID()}@example.com`;
    const first = await startRecovery(email);
    const challengeTicket = first.ticket;

    const secondResponse = await post('/api/auth/login/two-factor/recovery', {
      ticket: challengeTicket,
    });
    expect(secondResponse.status).toBe(200);
    const active = await stand.prisma.twoFactorRecovery.findMany({
      where: { userId: first.userId, status: { in: ['DRAFT', 'PENDING'] } },
    });
    expect(active).toHaveLength(1);
    expect(active[0]!.id).not.toBe(first.recoveryId);

    const oldCancel = await post('/api/auth/login/two-factor/recovery/cancel', {
      token: first.cancelToken,
    });
    expect(oldCancel.status).toBe(200);
    expect(await oldCancel.json()).toEqual({ outcome: 'superseded' });

    await stand.prisma.user.update({
      where: { id: first.userId },
      data: { platformRole: 'PLATFORM_ADMIN' },
    });
    await makeDue(active[0]!.id);
    const service = stand.apps[0]!.get(TwoFactorRecoveryService);
    await expect(service.complete(active[0]!.id)).resolves.toBe('cancelled');
    const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: first.userId } });
    expect(user.totpEnabledAt).not.toBeNull();
    expect(
      (await stand.prisma.twoFactorRecovery.findUniqueOrThrow({ where: { id: active[0]!.id } }))
        .status,
    ).toBe('CANCELLED');
  });

  it('keeps the existing PENDING recovery and its deadline when a superseding mail send fails (UL-486)', async () => {
    const email = `two-factor-recovery-keep-${crypto.randomUUID()}@example.com`;
    const first = await startRecovery(email);
    const before = await stand.prisma.twoFactorRecovery.findUniqueOrThrow({
      where: { id: first.recoveryId },
    });

    send.mockRejectedValueOnce(new Error('smtp unavailable'));
    const failedReplacement = await post('/api/auth/login/two-factor/recovery', {
      ticket: first.ticket,
    });
    expect(failedReplacement.status).toBe(503);

    const after = await stand.prisma.twoFactorRecovery.findUniqueOrThrow({
      where: { id: first.recoveryId },
    });
    expect(after.status).toBe('PENDING');
    expect(after.executeAt.getTime()).toBe(before.executeAt.getTime());

    await makeDue(first.recoveryId);
    const service = stand.apps[0]!.get(TwoFactorRecoveryService);
    await expect(service.complete(first.recoveryId)).resolves.toBe('completed');
  });

  it('re-checks platform role and challenge liveness under the user lock in createDraft (UL-486)', async () => {
    const email = `two-factor-recovery-lock-${crypto.randomUUID()}@example.com`;
    const { id, accessToken } = await registerAndConfirm(email);
    await enableTwoFactor(accessToken);
    const challenge = await stand.prisma.twoFactorLoginChallenge.create({
      data: {
        userId: id,
        kind: 'EMAIL_LINK',
        tokenHash: hashRecoveryCancelToken(`ticket-${id}`),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await stand.prisma.user.update({ where: { id }, data: { platformRole: 'PLATFORM_ADMIN' } });

    const repository = stand.apps[0]!.get(TwoFactorRecoveryRepository);
    const outcome = await repository.createDraft(
      {
        userId: id,
        challengeId: challenge.id,
        cancelTokenHash: '0'.repeat(64),
        draftTokenEncrypted: null,
        executeAt: new Date(Date.now() + 60_000),
      },
      () => Promise.resolve(),
    );
    expect(outcome).toEqual({ status: 'unavailable' });

    await stand.prisma.user.update({ where: { id }, data: { platformRole: null } });
    await stand.prisma.twoFactorLoginChallenge.delete({ where: { id: challenge.id } });
    const removed = await repository.createDraft(
      {
        userId: id,
        challengeId: challenge.id,
        cancelTokenHash: '1'.repeat(64),
        draftTokenEncrypted: null,
        executeAt: new Date(Date.now() + 60_000),
      },
      () => Promise.resolve(),
    );
    expect(removed).toEqual({ status: 'invalid_challenge' });
  });
});
