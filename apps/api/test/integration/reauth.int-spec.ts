import {
  LoginResponseSchema,
  ReauthCodeResponseSchema,
  ReauthResponseSchema,
  ReauthStatusResponseSchema,
  TwoFactorSetupConfirmResponseSchema,
  TwoFactorSetupStartResponseSchema,
} from '@app/contracts';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LogMailTransport } from '../../src/core/mail/log.transport.js';
import { bucketKey, RateLimitStore } from '../../src/core/rate-limit/rate-limit.store.js';
import type { MailMessage } from '../../src/core/mail/mail.types.js';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import { totpAt } from '../../src/modules/auth/two-factor/totp.js';
import { useStand } from './support/stand.js';
import { caseTimeout, waitFor } from './support/wait.js';

// UL-484: enabling 2FA needs a fresh re-authentication of the session (decision: UL-484 #105).

const passwordBreach = vi
  .spyOn(PasswordBreachService.prototype, 'isBlocked')
  .mockResolvedValue(false);
afterAll(() => {
  passwordBreach.mockRestore();
});

const letters: MailMessage[] = [];
const send = vi.spyOn(LogMailTransport.prototype, 'send');
afterAll(() => {
  send.mockRestore();
});
beforeEach(() => {
  letters.length = 0;
  send.mockImplementation((message: MailMessage) => {
    letters.push(message);
    return Promise.resolve();
  });
});

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const password = 'reauth-integration-passphrase';
const MINUTE_MS = 60_000;

async function api(path: string, init: RequestInit = {}, token?: string): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body) headers.set('content-type', 'application/json');
  if (token) headers.set('authorization', `Bearer ${token}`);
  return fetch(`${await stand.apps[0]!.getUrl()}${path}`, { ...init, headers });
}

function post(path: string, body: unknown, token?: string): Promise<Response> {
  return api(path, { method: 'POST', body: JSON.stringify(body) }, token);
}

async function codeOf(response: Response): Promise<string | undefined> {
  return ((await response.json()) as { code?: string }).code;
}

interface Account {
  id: string;
  email: string;
  accessToken: string;
  sessionId: string;
}

async function signedIn(options: { passwordless?: boolean } = {}): Promise<Account> {
  const email = `reauth-${crypto.randomUUID()}@example.com`;
  const registration = await post('/api/auth/register', {
    name: 'Rea',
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
  // A passwordless account (email link, GitHub, Google, Apple) keeps UNUSABLE_PASSWORD_HASH.
  if (options.passwordless) {
    await stand.prisma.user.update({ where: { id }, data: { passwordHash: '!' } });
  }
  const session = await stand.prisma.session.findFirstOrThrow({
    where: { userId: id },
    orderBy: { createdAt: 'desc' },
  });
  return { id, email, accessToken, sessionId: session.id };
}

function reauthRows(userId: string) {
  return stand.prisma.auditLog.findMany({
    where: { action: 'auth.reauth', actorUserId: userId },
    orderBy: { id: 'asc' },
  });
}

/** The 6-digit code of the last re-authentication letter to `email`. */
function mailedCode(email: string): string {
  const letter = letters.filter((message) => message.to === email).at(-1);
  const code = /\b(\d{6})\b/.exec(letter?.subject ?? '')?.[1];
  if (!code) throw new Error(`no re-authentication code was mailed to ${email}`);
  return code;
}

function otherCode(code: string): string {
  return String((Number(code) + 1) % 1_000_000).padStart(6, '0');
}

describe('re-authentication before enabling 2FA (UL-484)', () => {
  it('issues no secret without a re-authentication, and one after the password', async () => {
    const user = await signedIn();

    const status = ReauthStatusResponseSchema.parse(
      await (await api('/api/auth/reauth', {}, user.accessToken)).json(),
    );
    expect(status).toEqual({ method: 'password', expiresAt: null });

    const refused = await post('/api/auth/two-factor/setup', {}, user.accessToken);
    expect(refused.status).toBe(403);
    expect(await codeOf(refused)).toBe('auth.reauth_required');
    const untouched = await stand.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(untouched.totpSecretEncrypted).toBeNull();

    const wrong = await post(
      '/api/auth/reauth',
      { password: 'not-the-password' },
      user.accessToken,
    );
    // 403, not 401: the access token was accepted, so clients must not refresh and retry.
    expect(wrong.status).toBe(403);
    expect(await codeOf(wrong)).toBe('auth.reauth_invalid');
    expect((await post('/api/auth/two-factor/setup', {}, user.accessToken)).status).toBe(403);

    const before = Date.now();
    const right = await post('/api/auth/reauth', { password }, user.accessToken);
    expect(right.status).toBe(200);
    const window = ReauthResponseSchema.parse(await right.json());
    expect(window.method).toBe('password');
    const expiresAt = Date.parse(window.expiresAt);
    expect(expiresAt).toBeGreaterThanOrEqual(before + 10 * MINUTE_MS - 1_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 10 * MINUTE_MS);

    const session = await stand.prisma.session.findUniqueOrThrow({ where: { id: user.sessionId } });
    expect(session.reauthMethod).toBe('PASSWORD');
    expect(session.reauthenticatedAt).not.toBeNull();

    const setup = await post('/api/auth/two-factor/setup', {}, user.accessToken);
    expect(setup.status).toBe(200);
    const { secret } = TwoFactorSetupStartResponseSchema.parse(await setup.json());
    expect(secret).toMatch(/^[A-Z2-9]{32}$/);

    const rows = await reauthRows(user.id);
    expect(rows.map((row) => [row.meta, row.sessionId])).toEqual([
      [{ outcome: 'failure', method: 'password' }, user.sessionId],
      [{ outcome: 'success', method: 'password' }, user.sessionId],
    ]);
    expect(rows.every((row) => row.ip !== null)).toBe(true);
    // Neither the password nor anything derived from it reaches the journal.
    expect(JSON.stringify(rows)).not.toContain(password);
  });

  it(
    'asks again once the 10-minute window has passed, at setup and at the binding step',
    async () => {
      const user = await signedIn();
      expect((await post('/api/auth/reauth', { password }, user.accessToken)).status).toBe(200);
      const setup = TwoFactorSetupStartResponseSchema.parse(
        await (await post('/api/auth/two-factor/setup', {}, user.accessToken)).json(),
      );

      // The window does not slide: using it (the setup above) did not extend it.
      await stand.prisma.session.update({
        where: { id: user.sessionId },
        data: { reauthenticatedAt: new Date(Date.now() - 10 * MINUTE_MS - 1_000) },
      });
      const code = totpAt(setup.secret, Math.floor(Date.now() / 1000 / 30));
      const stale = await post('/api/auth/two-factor/confirm', { code }, user.accessToken);
      expect(stale.status).toBe(403);
      expect(await codeOf(stale)).toBe('auth.reauth_required');
      const restart = await post('/api/auth/two-factor/setup', {}, user.accessToken);
      expect(restart.status).toBe(403);
      expect(await codeOf(restart)).toBe('auth.reauth_required');
      expect(
        ReauthStatusResponseSchema.parse(
          await (await api('/api/auth/reauth', {}, user.accessToken)).json(),
        ).expiresAt,
      ).toBeNull();
      const still = await stand.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(still.totpEnabledAt).toBeNull();

      expect((await post('/api/auth/reauth', { password }, user.accessToken)).status).toBe(200);
      const confirm = await post('/api/auth/two-factor/confirm', { code }, user.accessToken);
      expect(confirm.status).toBe(200);
      TwoFactorSetupConfirmResponseSchema.parse(await confirm.json());

      const [enabled] = await stand.prisma.auditLog.findMany({
        where: { action: 'two_factor.enable', subjectUserId: user.id },
      });
      expect(enabled).toMatchObject({
        actorUserId: user.id,
        sessionId: user.sessionId,
        after: { enabled: true },
      });
      // The existing UL-485 notice, with its "this was not me" path, still follows the enable.
      await waitFor(() => {
        const notice = letters.find(
          (message) =>
            message.to === user.email &&
            message.subject.includes('Two-factor authentication enabled'),
        );
        expect(notice?.text).toContain('/settings/security');
      });
    },
    caseTimeout(1),
  );

  it('keeps the window to the session that re-authenticated', async () => {
    const user = await signedIn();
    const other = await post('/api/auth/login', { email: user.email, password });
    const { accessToken: otherToken } = LoginResponseSchema.parse(await other.json());
    expect((await post('/api/auth/reauth', { password }, user.accessToken)).status).toBe(200);

    const refused = await post('/api/auth/two-factor/setup', {}, otherToken);
    expect(refused.status).toBe(403);
    expect(await codeOf(refused)).toBe('auth.reauth_required');
  });

  it('lets a passwordless account re-authenticate with a single-use emailed code', async () => {
    const user = await signedIn({ passwordless: true });
    const status = ReauthStatusResponseSchema.parse(
      await (await api('/api/auth/reauth', {}, user.accessToken)).json(),
    );
    expect(status).toEqual({ method: 'email_code', expiresAt: null });

    // An account without a password has no password to send.
    const byPassword = await post('/api/auth/reauth', { password }, user.accessToken);
    expect(byPassword.status).toBe(409);
    expect(await codeOf(byPassword)).toBe('auth.reauth_method_unavailable');
    // Without a mailed code there is nothing to match.
    const early = await post('/api/auth/reauth', { code: '123456' }, user.accessToken);
    expect(early.status).toBe(403);

    const sent = await post('/api/auth/reauth/code', {}, user.accessToken);
    expect(sent.status).toBe(200);
    const delivery = ReauthCodeResponseSchema.parse(await sent.json());
    expect(delivery.resendAfterSeconds).toBe(60);
    expect(Date.parse(delivery.expiresAt)).toBeLessThanOrEqual(Date.now() + 10 * MINUTE_MS);
    const code = mailedCode(user.email);

    const session = await stand.prisma.session.findUniqueOrThrow({ where: { id: user.sessionId } });
    // Stored as an HMAC, never as the code.
    expect(session.reauthCodeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(session.reauthCodeHash).not.toContain(code);

    // At most one letter a minute.
    const again = await post('/api/auth/reauth/code', {}, user.accessToken);
    expect(again.status).toBe(429);
    expect(await codeOf(again)).toBe('auth.too_many_reauth_codes');
    expect(Number(again.headers.get('retry-after'))).toBeGreaterThan(0);

    const wrong = await post('/api/auth/reauth', { code: otherCode(code) }, user.accessToken);
    expect(wrong.status).toBe(403);
    expect(await codeOf(wrong)).toBe('auth.reauth_invalid');

    const right = await post('/api/auth/reauth', { code }, user.accessToken);
    expect(right.status).toBe(200);
    expect(ReauthResponseSchema.parse(await right.json()).method).toBe('email_code');
    const reauthenticated = await stand.prisma.session.findUniqueOrThrow({
      where: { id: user.sessionId },
    });
    expect(reauthenticated.reauthMethod).toBe('EMAIL_CODE');
    expect(reauthenticated.reauthCodeHash).toBeNull();

    // Spent: the same code does not open another window.
    const replay = await post('/api/auth/reauth', { code }, user.accessToken);
    expect(replay.status).toBe(403);

    // The guard is satisfied; the account still cannot enable 2FA without a password (UL-161).
    const setup = await post('/api/auth/two-factor/setup', {}, user.accessToken);
    expect(setup.status).toBe(409);
    expect(await codeOf(setup)).toBe('auth.two_factor_password_required');

    expect((await reauthRows(user.id)).map((row) => row.meta)).toEqual([
      { outcome: 'failure', method: 'email_code' },
      { outcome: 'failure', method: 'email_code' },
      { outcome: 'success', method: 'email_code' },
      { outcome: 'failure', method: 'email_code' },
    ]);
  });

  it('refuses a code to an account that has a password', async () => {
    const user = await signedIn();
    const lettersBefore = letters.length;
    const response = await post('/api/auth/reauth/code', {}, user.accessToken);
    expect(response.status).toBe(409);
    expect(await codeOf(response)).toBe('auth.reauth_method_unavailable');
    expect(letters).toHaveLength(lettersBefore);
  });

  it('kills a code after 5 wrong guesses and when it expires', async () => {
    const user = await signedIn({ passwordless: true });
    expect((await post('/api/auth/reauth/code', {}, user.accessToken)).status).toBe(200);
    const code = mailedCode(user.email);

    await stand.prisma.session.update({
      where: { id: user.sessionId },
      data: { reauthCodeAttempts: 5 },
    });
    expect((await post('/api/auth/reauth', { code }, user.accessToken)).status).toBe(403);

    await stand.prisma.session.update({
      where: { id: user.sessionId },
      data: { reauthCodeAttempts: 0, reauthCodeExpiresAt: new Date(Date.now() - 1_000) },
    });
    expect((await post('/api/auth/reauth', { code }, user.accessToken)).status).toBe(403);
  });

  it('counts wrong codes on the code itself', async () => {
    const user = await signedIn({ passwordless: true });
    expect((await post('/api/auth/reauth/code', {}, user.accessToken)).status).toBe(200);
    const code = mailedCode(user.email);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(
        (await post('/api/auth/reauth', { code: otherCode(code) }, user.accessToken)).status,
      ).toBe(403);
    }
    const session = await stand.prisma.session.findUniqueOrThrow({ where: { id: user.sessionId } });
    expect(session.reauthCodeAttempts).toBe(3);
    expect((await post('/api/auth/reauth', { code }, user.accessToken)).status).toBe(200);
  });

  it('allows 5 failures per 15 minutes and answers 429 with Retry-After after that', async () => {
    const user = await signedIn();
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const wrong = await post(
        '/api/auth/reauth',
        { password: `wrong-${String(attempt)}` },
        user.accessToken,
      );
      expect(wrong.status).toBe(403);
    }
    // Even the right password waits now.
    const limited = await post('/api/auth/reauth', { password }, user.accessToken);
    expect(limited.status).toBe(429);
    expect(await codeOf(limited)).toBe('auth.too_many_reauth_attempts');
    const retryAfter = Number(limited.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(15 * 60);
  });

  it('counts failures only: successful re-authentications never use the budget up', async () => {
    const user = await signedIn();
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      expect((await post('/api/auth/reauth', { password }, user.accessToken)).status).toBe(200);
    }
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      expect((await post('/api/auth/reauth', { password: 'wrong' }, user.accessToken)).status).toBe(
        403,
      );
    }
    expect((await post('/api/auth/reauth', { password }, user.accessToken)).status).toBe(200);
  });

  it('spends a code once when it is submitted twice in parallel', async () => {
    const user = await signedIn({ passwordless: true });
    expect((await post('/api/auth/reauth/code', {}, user.accessToken)).status).toBe(200);
    const code = mailedCode(user.email);

    const answers = await Promise.all([
      post('/api/auth/reauth', { code }, user.accessToken),
      post('/api/auth/reauth', { code }, user.accessToken),
    ]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 403]);
    expect(
      (await reauthRows(user.id)).map((row) => (row.meta as { outcome: string }).outcome).sort(),
    ).toEqual(['failure', 'success']);
  });

  it('journals a throttled attempt too', async () => {
    const user = await signedIn();
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect((await post('/api/auth/reauth', { password: 'wrong' }, user.accessToken)).status).toBe(
        403,
      );
    }
    // Refused again and again: the journal keeps one `throttled` row per window.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect((await post('/api/auth/reauth', { password }, user.accessToken)).status).toBe(429);
    }
    const outcomes = (await reauthRows(user.id)).map(
      (row) => (row.meta as { outcome: string }).outcome,
    );
    expect(outcomes).toEqual([...Array<string>(5).fill('failure'), 'throttled']);
  });

  it('accepts the other field as null, as clients that encode defaults send it', async () => {
    const user = await signedIn();
    const answer = await post('/api/auth/reauth', { password, code: null }, user.accessToken);
    expect(answer.status).toBe(200);
  });

  it('gives a success back only to the window it was counted in', async () => {
    const store = new RateLimitStore(stand.redis);
    const bucket = {
      scope: 'reauth-spec',
      subject: crypto.randomUUID(),
      limit: 5,
      windowMs: 60_000,
    };
    const key = bucketKey(bucket);

    const first = await store.consumeAttempt([bucket]);
    if (!first.allowed) throw new Error('expected the first attempt to pass');
    // The window expires; a failure opens the next one.
    await stand.redis.del([key, `${key}:gen`]);
    expect((await store.consumeAttempt([bucket])).allowed).toBe(true);
    await store.release(first.receipt);
    expect(await stand.redis.get(key)).toBe('1');

    const current = await store.consumeAttempt([bucket]);
    if (!current.allowed) throw new Error('expected the attempt to pass');
    expect(await stand.redis.get(key)).toBe('2');
    await store.release(current.receipt);
    expect(await stand.redis.get(key)).toBe('1');
  });

  it('validates the body: exactly one of password or a 6-digit code', async () => {
    const user = await signedIn();
    for (const body of [{}, { password, code: '123456' }, { code: '12345' }, { password: '' }]) {
      expect((await post('/api/auth/reauth', body, user.accessToken)).status).toBe(400);
    }
  });
});
