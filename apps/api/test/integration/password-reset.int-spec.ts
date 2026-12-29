// Password reset by one-time email link (UL-754) on real Postgres and Redis, with two api
// replicas: the uniform answer for unknown addresses, single use, expiry, superseding, session
// revocation across replicas, preserved two-factor authentication, the Redis rate limits both
// replicas share and the privacy of logs and letters.
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  LoginResponseSchema,
  LoginTwoFactorRequiredResponseSchema,
  PasswordResetRateLimitResponseSchema,
  PasswordResetRequestResponseSchema,
} from '@app/contracts';
import { argon2id, hash, verify } from 'argon2';
import type { Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseTwoFactorKeyRing, type TwoFactorKeyRing } from '../../src/core/config/env.js';
import { LogMailTransport } from '../../src/core/mail/log.transport.js';
import type { MailMessage } from '../../src/core/mail/mail.types.js';
import type { Queue } from 'bullmq';
import { getQueueToken } from '@nestjs/bullmq';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import { SessionRepository } from '../../src/modules/auth/session/session.repository.js';
import { completeRecoveryJobId } from '../../src/modules/auth/two-factor/two-factor-recovery.queue.js';
import { TwoFactorRecoveryService } from '../../src/modules/auth/two-factor/two-factor-recovery.service.js';
import { encryptTotpSecret } from '../../src/modules/auth/two-factor/two-factor.secrets.js';
import { totpAt } from '../../src/modules/auth/two-factor/totp.js';
import { createMailbox } from './support/mail.js';
import { useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const passwordBreach = vi
  .spyOn(PasswordBreachService.prototype, 'isBlocked')
  .mockResolvedValue(false);
afterAll(() => {
  passwordBreach.mockRestore();
});

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const jwt = new JwtService();

// Every letter either replica sends, in order.
const mailbox = createMailbox();
const { letters } = mailbox;
const send = vi.spyOn(LogMailTransport.prototype, 'send').mockImplementation(mailbox.capture);
// Every log line, to prove that no token, password or address is written.
const logged: string[] = [];
const logValue = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack ?? ''}`;
  if (value !== null && typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return Object.prototype.toString.call(value);
    }
  }
  return String(value);
};
const logSpies = (['log', 'warn', 'error'] as const).map((level) =>
  vi.spyOn(Logger.prototype, level).mockImplementation((message: unknown, ...params: unknown[]) => {
    logged.push([message, ...params].map(logValue).join(' '));
  }),
);
afterAll(() => {
  send.mockRestore();
  for (const spy of logSpies) spy.mockRestore();
});
beforeEach(() => {
  mailbox.reset();
  logged.length = 0;
});
afterEach(() => {
  for (const line of logged) {
    expect(line).not.toMatch(/@example\.com/i);
    expect(line).not.toContain(NEW_PASSWORD);
    expect(line).not.toContain(INITIAL_PASSWORD);
    for (const letter of letters) {
      const token = /\/reset-password#([A-Za-z0-9_-]{43})/.exec(letter.text)?.[1];
      if (token) expect(line).not.toContain(token);
    }
  }
});

const EMAIL = 'ada@example.com';
const INITIAL_PASSWORD = 'initial-horse-staple-42';
const NEW_PASSWORD = 'replaced-zebra-anchor-97';
const SECOND_PASSWORD = 'parallel-copper-lantern-55';
const TEST_AGENT = 'password-reset-integration-test';
const NATIVE = { 'x-client': 'android', 'x-app-version': '1.0.0' };
const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

async function url(path: string, instance = 0): Promise<string> {
  return `${await stand.apps[instance]!.getUrl()}/api${path}`;
}

async function post(
  path: string,
  body: unknown,
  { instance = 0, headers = {} }: { instance?: number; headers?: Record<string, string> } = {},
): Promise<Response> {
  return fetch(await url(path, instance), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

interface UserOptions {
  email?: string;
  password?: string | null;
  verified?: boolean;
  deactivated?: boolean;
  locale?: 'en' | 'ru' | null;
}

/** A user row straight in Postgres: `password` null means the passwordless sentinel `'!'`. */
async function createUser(options: UserOptions = {}): Promise<string> {
  const {
    email = EMAIL,
    password = INITIAL_PASSWORD,
    verified = true,
    deactivated = false,
    locale = null,
  } = options;
  const user = await stand.prisma.user.create({
    data: {
      name: 'Ada',
      email,
      passwordHash: password === null ? '!' : await hash(password, { type: argon2id }),
      emailVerifiedAt: verified ? new Date() : null,
      deactivatedAt: deactivated ? new Date() : null,
      locale,
    },
  });
  return user.id;
}

/** Requests a reset letter and waits until the transport got it (it is sent after the answer). */
async function requestResetLetter(
  email = EMAIL,
  options: { instance?: number; headers?: Record<string, string> } = {},
): Promise<MailMessage> {
  const before = letters.length;
  const next = mailbox.nextMail();
  const response = await post(
    '/auth/password-reset/request',
    { email },
    { headers: { 'user-agent': TEST_AGENT, ...options.headers }, instance: options.instance },
  );
  expect(response.status).toBe(202);
  const letter = await next;
  expect(letters.length).toBe(before + 1);
  return letter;
}

function tokenOf(letter: MailMessage): string {
  const token = /\/reset-password#([A-Za-z0-9_-]{43})/.exec(letter.text)?.[1];
  if (!token) throw new Error('Expected a reset link with a token in the letter');
  return token;
}

async function confirmToken(
  token: string,
  password: string,
  options: { instance?: number; headers?: Record<string, string> } = {},
): Promise<Response> {
  return post(
    '/auth/password-reset/confirm',
    { token, password, confirmPassword: password },
    { headers: { 'user-agent': CHROME, ...options.headers }, instance: options.instance },
  );
}

interface Device {
  sid: string;
  accessToken: string;
  refreshCookie: string;
}

/** A real password sign-in: a session row, its access token and the refresh cookie. */
async function signIn(
  email: string,
  password: string,
  options: { instance?: number } = {},
): Promise<Device> {
  const response = await post('/auth/login', { email, password }, options);
  expect(response.status).toBe(200);
  const { accessToken } = LoginResponseSchema.parse(await response.json());
  const { sid } = jwt.decode<{ sid: string }>(accessToken);
  const value = /(?:^|[;,] *)refresh_token=([^;]*)/.exec(response.headers.get('set-cookie') ?? '');
  if (!value?.[1]) throw new Error('Expected a refresh_token cookie');
  return { sid, accessToken, refreshCookie: `refresh_token=${value[1]}` };
}

function closedByServer(client: Socket): Promise<string> {
  return new Promise((resolve) => {
    client.once('disconnect', resolve);
  });
}

/** Ends with the socket still open: nothing disconnected it within a short wait. */
async function expectStillConnected(client: Socket): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(client.connected).toBe(true);
}

function twoFactorKeyRing(): TwoFactorKeyRing {
  const keyRing = parseTwoFactorKeyRing(process.env.TWO_FACTOR_ENCRYPTION_KEYS ?? '');
  if (!keyRing) throw new Error('The integration stand needs TWO_FACTOR_ENCRYPTION_KEYS');
  return keyRing;
}

function currentTotp(): string {
  return totpAt(TOTP_SECRET, Math.floor(Date.now() / 1000 / 30));
}

async function expectInvalidToken(response: Response): Promise<void> {
  expect(response.status).toBe(410);
  expect(await response.json()).toMatchObject({ code: 'auth.password_reset_invalid' });
}

it(
  'answers the same for registered, unknown and differently cased addresses, and stores only a hash',
  async () => {
    const userId = await createUser();

    const startedUnknown = Date.now();
    const unknown = await post(
      '/auth/password-reset/request',
      { email: 'nobody@example.com' },
      { headers: { 'user-agent': TEST_AGENT } },
    );
    const unknownMs = Date.now() - startedUnknown;
    const startedKnown = Date.now();
    const known = await post(
      '/auth/password-reset/request',
      { email: ' Ada@Example.com ' },
      { instance: 1, headers: { 'user-agent': TEST_AGENT } },
    );
    const knownMs = Date.now() - startedKnown;

    expect(unknown.status).toBe(202);
    expect(known.status).toBe(202);
    const unknownBody: unknown = await unknown.json();
    expect(await known.json()).toEqual(unknownBody);
    expect(PasswordResetRequestResponseSchema.parse(unknownBody)).toEqual({ expiresInMinutes: 30 });
    expect(unknownMs).toBeGreaterThanOrEqual(390);
    expect(knownMs).toBeGreaterThanOrEqual(390);

    await mailbox.waitForCount(1);
    expect(letters).toHaveLength(1);
    const letter = letters[0]!;
    // To the address as stored, not as typed.
    expect(letter.to).toBe(EMAIL);
    const token = tokenOf(letter);
    expect(letter.text).toContain(`/reset-password#${token}`);
    expect(letter.text).not.toMatch(/\/reset-password\?/);

    // Only the hash is stored, with the request's client.
    const row = await stand.prisma.passwordResetToken.findFirstOrThrow({ where: { userId } });
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.tokenHash).not.toContain(token);
    expect(row.requestIp).toBe('127.0.0.1');
    expect(row.requestUserAgent).toBe(TEST_AGENT);
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(30 * 60_000);
    expect(await stand.prisma.passwordResetToken.count()).toBe(1);
  },
  caseTimeout(2),
);

it('sends no letter to a deactivated account while keeping the same 202', async () => {
  await createUser({ deactivated: true });
  const response = await post('/auth/password-reset/request', { email: EMAIL });
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ expiresInMinutes: 30 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(letters).toHaveLength(0);
  expect(await stand.prisma.passwordResetToken.count()).toBe(0);
});

it('rejects malformed bodies by the contract', async () => {
  for (const body of [
    { email: 'not-an-address' },
    {},
    { token: 'short', password: NEW_PASSWORD, confirmPassword: NEW_PASSWORD },
    {
      token: 'A'.repeat(43),
      password: NEW_PASSWORD,
      confirmPassword: `${NEW_PASSWORD}-no`,
    },
  ]) {
    const path = 'token' in body ? '/auth/password-reset/confirm' : '/auth/password-reset/request';
    const response = await post(path, body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'validation.failed' });
  }
});

it(
  'replaces the password, verifies no already-verified address again, revokes every session and notifies without secrets',
  async () => {
    const userId = await createUser({ locale: 'en' });
    const before = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    await stand.prisma.passkey.create({
      data: {
        userId,
        credentialId: 'credential-of-ada',
        publicKey: Buffer.from('public-key'),
        backedUp: false,
        name: 'Laptop',
      },
    });
    await stand.prisma.externalAccount.create({
      data: { userId, provider: 'github', providerAccountId: '992211', providerLogin: 'ada' },
    });
    const first = await signIn(EMAIL, INITIAL_PASSWORD);
    const nativeLogin = await post(
      '/auth/login',
      { email: EMAIL, password: INITIAL_PASSWORD },
      { instance: 1, headers: NATIVE },
    );
    expect(nativeLogin.status).toBe(200);
    const native = LoginResponseSchema.parse(await nativeLogin.json());
    // A bystander's socket must survive the reset.
    await createUser({ email: 'bystander@example.com' });
    const bystander = await signIn('bystander@example.com', INITIAL_PASSWORD);
    const socket = await stand.connect(stand.apps[1]!, 'reset-target', {
      token: first.accessToken,
    });
    const bystanderSocket = await stand.connect(stand.apps[0]!, 'bystander', {
      token: bystander.accessToken,
    });
    const gone = closedByServer(socket);

    const letter = await requestResetLetter(EMAIL, { instance: 1 });
    const token = tokenOf(letter);
    const notice = mailbox.waitForLetter(
      (candidate) => candidate.idempotencyKey?.startsWith('password-changed/') === true,
      'the password-changed notice',
    );
    const confirmed = await confirmToken(token, NEW_PASSWORD, { instance: 0 });
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({
      status: 'password_reset',
      remaining: { passkeys: 1, linked: ['github'] },
    });

    // The password is replaced; the already verified address keeps its first timestamp.
    const after = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    await expect(verify(after.passwordHash, NEW_PASSWORD)).resolves.toBe(true);
    await expect(verify(after.passwordHash, INITIAL_PASSWORD)).resolves.toBe(false);
    expect(after.emailVerifiedAt?.getTime()).toBe(before.emailVerifiedAt?.getTime());

    // Every session dies at once: access tokens, refresh cookies and the open socket, on both replicas.
    const sessions = await stand.prisma.session.findMany({ where: { userId } });
    expect(sessions).toHaveLength(2);
    for (const session of sessions) expect(session.revokedAt).not.toBeNull();
    expect(await gone).toBe('io server disconnect');
    const me = await fetch(await url('/auth/me', 1), {
      headers: { authorization: `Bearer ${first.accessToken}` },
    });
    expect(me.status).toBe(401);
    const refresh = await fetch(await url('/auth/refresh', 1), {
      method: 'POST',
      headers: { cookie: first.refreshCookie },
    });
    expect(refresh.status).toBe(401);
    const nativeMe = await fetch(await url('/auth/me', 0), {
      headers: { authorization: `Bearer ${native.accessToken}` },
    });
    expect(nativeMe.status).toBe(401);
    const nativeRefresh = await post(
      '/auth/refresh',
      { refreshToken: native.refreshToken },
      { headers: NATIVE },
    );
    expect(nativeRefresh.status).toBe(401);
    await expectStillConnected(bystanderSocket);

    // Passkeys and external accounts survive: they are the owner's own access.
    expect(await stand.prisma.passkey.count({ where: { userId } })).toBe(1);
    expect(await stand.prisma.externalAccount.count({ where: { userId } })).toBe(1);

    // The old password is dead, the new one signs in.
    const oldLogin = await post('/auth/login', { email: EMAIL, password: INITIAL_PASSWORD });
    expect(oldLogin.status).toBe(401);
    await signIn(EMAIL, NEW_PASSWORD);

    // The notice carries neither the token nor a password, and names no secret in its text.
    const noticeLetter = await notice;
    expect(noticeLetter.to).toBe(EMAIL);
    expect(noticeLetter.text).not.toContain(token);
    expect(noticeLetter.text).not.toContain(NEW_PASSWORD);
    expect(noticeLetter.text).not.toContain(INITIAL_PASSWORD);
    expect(noticeLetter.text).toContain(
      'These ways into the account were not changed: 1 passkey; GitHub (ada).',
    );
  },
  caseTimeout(4),
);

it(
  'adds nothing to the notice of an account with no passkey or linked account',
  async () => {
    await createUser({ locale: 'en' });
    const token = tokenOf(await requestResetLetter());
    const confirmed = await confirmToken(token, NEW_PASSWORD);
    expect(await confirmed.json()).toEqual({
      status: 'password_reset',
      remaining: { passkeys: 0, linked: [] },
    });
    const notice = await mailbox.waitForLetter(
      (letter) => letter.idempotencyKey?.startsWith('password-changed/') === true,
      'the password-changed notice',
    );
    expect(notice.text).not.toContain('ways into the account');
  },
  caseTimeout(2),
);

it('lets a passwordless unverified account set a password and verifies its address', async () => {
  const userId = await createUser({ password: null, verified: false });
  const before = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
  expect(before.passwordHash).toBe('!');
  expect(before.emailVerifiedAt).toBeNull();

  const letter = await requestResetLetter();
  const confirmed = await confirmToken(tokenOf(letter), NEW_PASSWORD);
  expect(confirmed.status).toBe(200);

  const after = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
  expect(after.passwordHash).toMatch(/^\$argon2id\$/);
  expect(after.emailVerifiedAt).toBeInstanceOf(Date);
  await signIn(EMAIL, NEW_PASSWORD);
});

it(
  'drops what whoever registered a never-confirmed address may have planted',
  async () => {
    const userId = await createUser();
    const planted = await signIn(EMAIL, INITIAL_PASSWORD);
    // The gate refuses these steps to an unconfirmed account today, so the rows go in directly.
    await stand.prisma.user.update({
      where: { id: userId },
      data: {
        emailVerifiedAt: null,
        totpSecretEncrypted: encryptTotpSecret(TOTP_SECRET, twoFactorKeyRing()),
        totpEnabledAt: new Date(),
        totpGeneration: 3,
      },
    });
    await stand.prisma.twoFactorBackupCode.create({ data: { userId, codeHash: 'b'.repeat(64) } });
    await stand.prisma.passkey.create({
      data: {
        userId,
        credentialId: 'credential-of-the-registrant',
        publicKey: Buffer.from('public-key'),
        backedUp: false,
        name: 'Planted',
      },
    });

    const letter = await requestResetLetter();
    const confirmed = await confirmToken(tokenOf(letter), NEW_PASSWORD);
    expect(confirmed.status).toBe(200);
    // Read after the sweep: the planted passkey is not reported as a way in.
    expect(await confirmed.json()).toMatchObject({ remaining: { passkeys: 0 } });

    const after = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(after.emailVerifiedAt).not.toBeNull();
    expect(after.totpEnabledAt).toBeNull();
    expect(after.totpSecretEncrypted).toBeNull();
    expect(await stand.prisma.twoFactorBackupCode.count({ where: { userId } })).toBe(0);
    expect(await stand.prisma.passkey.count({ where: { userId } })).toBe(0);
    const session = await stand.prisma.session.findUniqueOrThrow({ where: { id: planted.sid } });
    expect(session.revokedAt).not.toBeNull();
    // The owner gets in with the new password, not stopped by a factor they never set up.
    await signIn(EMAIL, NEW_PASSWORD);
  },
  caseTimeout(3),
);

it('ends an emailed sign-in link that was sent before the reset', async () => {
  await createUser();
  const next = mailbox.nextMail();
  expect((await post('/auth/email-link', { email: EMAIL })).status).toBe(202);
  const linkToken = /\/login\/link#([A-Za-z0-9_-]{43})/.exec((await next).text)?.[1];
  expect(linkToken).toBeDefined();

  const letter = await requestResetLetter();
  expect((await confirmToken(tokenOf(letter), NEW_PASSWORD)).status).toBe(200);

  const signInByLink = await post('/auth/email-link/verify', { token: linkToken });
  expect(signInByLink.status).toBe(400);
  expect(await signInByLink.json()).toMatchObject({ code: 'auth.email_link_invalid' });
});

it(
  'answers 410, not a password error, for a dead token with a refused password',
  async () => {
    const userId = await createUser();
    passwordBreach.mockResolvedValue(true);
    try {
      const superseded = tokenOf(await requestResetLetter());
      const live = tokenOf(await requestResetLetter());
      await expectInvalidToken(await confirmToken(superseded, NEW_PASSWORD));

      // A live token still gets the password error, and is not spent by it.
      const refused = await confirmToken(live, NEW_PASSWORD);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        issues: [{ path: 'password', code: 'auth.password_compromised' }],
      });
      const where = { userId, supersededAt: null };
      expect((await stand.prisma.passwordResetToken.findFirstOrThrow({ where })).usedAt).toBeNull();

      await stand.prisma.passwordResetToken.updateMany({
        where,
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await expectInvalidToken(await confirmToken(live, NEW_PASSWORD));
      await stand.prisma.passwordResetToken.updateMany({
        where,
        data: { expiresAt: new Date(Date.now() + 60_000), usedAt: new Date() },
      });
      await expectInvalidToken(await confirmToken(live, NEW_PASSWORD));
    } finally {
      passwordBreach.mockResolvedValue(false);
    }
  },
  caseTimeout(2),
);

it('refuses the token of an account deactivated after the letter', async () => {
  const userId = await createUser();
  const token = tokenOf(await requestResetLetter());
  await stand.prisma.user.update({ where: { id: userId }, data: { deactivatedAt: new Date() } });
  await expectInvalidToken(await confirmToken(token, NEW_PASSWORD));
});

it(
  'preserves two-factor authentication and recovery codes, deletes unfinished challenges and still challenges a platform admin',
  async () => {
    const keyRing = twoFactorKeyRing();
    const userId = await createUser();
    await stand.prisma.user.update({
      where: { id: userId },
      data: {
        platformRole: 'PLATFORM_ADMIN',
        totpSecretEncrypted: encryptTotpSecret(TOTP_SECRET, keyRing),
        totpEnabledAt: new Date(),
        totpGeneration: 3,
      },
    });
    await stand.prisma.twoFactorBackupCode.create({
      data: { userId, codeHash: 'a'.repeat(64) },
    });

    // A sign-in that waits for its second factor leaves an unfinished challenge row.
    const challenged = await post('/auth/login', { email: EMAIL, password: INITIAL_PASSWORD });
    expect(challenged.status).toBe(401);
    LoginTwoFactorRequiredResponseSchema.parse(await challenged.json());
    expect(
      await stand.prisma.twoFactorLoginChallenge.count({ where: { userId, consumedAt: null } }),
    ).toBe(1);

    const before = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const letter = await requestResetLetter();
    const confirmed = await confirmToken(tokenOf(letter), NEW_PASSWORD, { instance: 1 });
    expect(confirmed.status).toBe(200);

    // Two-factor state and recovery codes are the owner's own: unchanged. Unfinished challenges die.
    const after = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(after.totpSecretEncrypted).toBe(before.totpSecretEncrypted);
    expect(after.totpEnabledAt?.getTime()).toBe(before.totpEnabledAt?.getTime());
    expect(after.totpGeneration).toBe(before.totpGeneration);
    expect(await stand.prisma.twoFactorBackupCode.count({ where: { userId } })).toBe(1);
    expect(
      await stand.prisma.twoFactorLoginChallenge.count({ where: { userId, consumedAt: null } }),
    ).toBe(0);

    // The new password alone is not enough: the second factor is still due, no session without it.
    const nextLogin = await post('/auth/login', { email: EMAIL, password: NEW_PASSWORD });
    expect(nextLogin.status).toBe(401);
    const challenge = LoginTwoFactorRequiredResponseSchema.parse(await nextLogin.json());
    expect(challenge.code).toBe('auth.two_factor_required');
    expect(await stand.prisma.session.count({ where: { userId } })).toBe(0);

    const completed = await post('/auth/login/two-factor', {
      ticket: challenge.twoFactorTicket,
      code: currentTotp(),
    });
    expect(completed.status).toBe(200);
    expect(await stand.prisma.session.count({ where: { userId } })).toBe(1);
  },
  caseTimeout(3),
);

it(
  'uses one token once and then answers the uniform 410',
  async () => {
    await createUser();
    const letter = await requestResetLetter();
    const token = tokenOf(letter);

    const first = await confirmToken(token, NEW_PASSWORD);
    expect(first.status).toBe(200);
    await expectInvalidToken(await confirmToken(token, SECOND_PASSWORD, { instance: 1 }));
    await expectInvalidToken(await confirmToken('Z'.repeat(43), SECOND_PASSWORD));
  },
  caseTimeout(2),
);

it(
  'supersedes the previous token when a new letter is requested',
  async () => {
    await createUser();
    const firstLetter = await requestResetLetter(EMAIL, { instance: 0 });
    const secondLetter = await requestResetLetter(EMAIL, { instance: 1 });
    expect(tokenOf(secondLetter)).not.toBe(tokenOf(firstLetter));

    await expectInvalidToken(await confirmToken(tokenOf(firstLetter), NEW_PASSWORD));
    const second = await confirmToken(tokenOf(secondLetter), NEW_PASSWORD, { instance: 1 });
    expect(second.status).toBe(200);
  },
  caseTimeout(2),
);

it('refuses an expired token with the same uniform 410', async () => {
  const userId = await createUser();
  const letter = await requestResetLetter();
  await stand.prisma.passwordResetToken.updateMany({
    where: { userId },
    data: { expiresAt: new Date(Date.now() - 1000) },
  });
  await expectInvalidToken(await confirmToken(tokenOf(letter), NEW_PASSWORD));
  const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
  await expect(verify(user.passwordHash, INITIAL_PASSWORD)).resolves.toBe(true);
});

it.each(['expired', 'superseded'] as const)(
  'refuses a token that is %s between the check and the use',
  async (death) => {
    const userId = await createUser();
    const token = tokenOf(await requestResetLetter());
    // The breach check runs after the token was found usable and before it is spent.
    passwordBreach.mockImplementationOnce(async () => {
      if (death === 'superseded') await requestResetLetter();
      else {
        await stand.prisma.passwordResetToken.updateMany({
          where: { userId },
          data: { expiresAt: new Date(Date.now() - 1000) },
        });
      }
      return false;
    });

    await expectInvalidToken(await confirmToken(token, NEW_PASSWORD));

    const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    await expect(verify(user.passwordHash, INITIAL_PASSWORD)).resolves.toBe(true);
    expect(
      await stand.prisma.passwordResetToken.count({ where: { userId, usedAt: { not: null } } }),
    ).toBe(0);
  },
  caseTimeout(2),
);

/** Waits until this many backends of the test database queue on a lock. */
const waitForBlocked = (count: number) =>
  waitFor(async () => {
    const [blocked] = await stand.prisma.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
    expect(blocked?.waiting).toBe(count);
  });

it.each([
  ['the sign-in', 200],
  ['the reset', 401],
] as const)(
  'leaves no session of the old password when a sign-in and a reset meet and %s goes first',
  async (first, signInStatus) => {
    const userId = await createUser();
    const token = tokenOf(await requestResetLetter());
    const signInOld = () => post('/auth/login', { email: EMAIL, password: INITIAL_PASSWORD });
    const reset = () => confirmToken(token, NEW_PASSWORD, { instance: 1 });

    // Hold the user row, so both have checked what they can without it and queue on the lock.
    const { oldLogin, confirmed } = await stand.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
        if (first === 'the sign-in') {
          const oldLogin = signInOld();
          await waitForBlocked(1);
          const confirmed = reset();
          await waitForBlocked(2);
          return { oldLogin, confirmed };
        }
        const confirmed = reset();
        await waitForBlocked(1);
        const oldLogin = signInOld();
        await waitForBlocked(2);
        return { oldLogin, confirmed };
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );

    expect((await confirmed).status).toBe(200);
    expect((await oldLogin).status).toBe(signInStatus);
    expect(await stand.prisma.session.count({ where: { userId, revokedAt: null } })).toBe(0);
  },
  caseTimeout(3),
);

/** Turns two-factor on and leaves one challenge row that has already expired. */
async function enableTwoFactorWithExpiredChallenge(userId: string): Promise<void> {
  await stand.prisma.user.update({
    where: { id: userId },
    data: {
      totpSecretEncrypted: encryptTotpSecret(TOTP_SECRET, twoFactorKeyRing()),
      totpEnabledAt: new Date(),
    },
  });
  await stand.prisma.twoFactorLoginChallenge.create({
    data: {
      userId,
      tokenHash: 'e'.repeat(64),
      kind: 'EMAIL_LINK',
      expiresAt: new Date(Date.now() - 60_000),
    },
  });
}

it(
  'does not deadlock with a two-factor sign-in that cleans up the same challenges (UL-811)',
  async () => {
    const userId = await createUser();
    await enableTwoFactorWithExpiredChallenge(userId);

    // What a reset does in its transaction: the user row first, then the challenges. A sign-in
    // that took the challenges first would now hold them and wait for the user row.
    const { login } = await stand.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
        const login = post('/auth/login', { email: EMAIL, password: INITIAL_PASSWORD });
        await waitForBlocked(1);
        await tx.twoFactorLoginChallenge.deleteMany({ where: { userId } });
        return { login };
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );

    const response = await login;
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: 'auth.two_factor_required' });
  },
  caseTimeout(1),
);

it(
  'ends a passwordless sign-in whose second factor was accepted just before the reset (UL-811)',
  async () => {
    const userId = await createUser();
    await enableTwoFactorWithExpiredChallenge(userId);
    const next = mailbox.nextMail();
    expect((await post('/auth/email-link', { email: EMAIL })).status).toBe(202);
    const linkToken = /\/login\/link#([A-Za-z0-9_-]{43})/.exec((await next).text)?.[1];
    const challenged = await post('/auth/email-link/verify', { token: linkToken });
    const { twoFactorTicket } = LoginTwoFactorRequiredResponseSchema.parse(await challenged.json());
    const resetToken = tokenOf(await requestResetLetter());

    // The whole reset lands after the code was checked and before the session is written.
    const create = SessionRepository.prototype.createIfTwoFactorUnchanged;
    const resetFirst = vi
      .spyOn(SessionRepository.prototype, 'createIfTwoFactorUnchanged')
      .mockImplementationOnce(async function (this: SessionRepository, ...args) {
        expect((await confirmToken(resetToken, NEW_PASSWORD, { instance: 1 })).status).toBe(200);
        return create.apply(this, args);
      });
    try {
      const completed = await post('/auth/login/two-factor', {
        ticket: twoFactorTicket,
        code: currentTotp(),
      });
      expect(completed.status).toBe(401);
      expect(await completed.json()).toMatchObject({ code: 'auth.two_factor_challenge_invalid' });
    } finally {
      resetFirst.mockRestore();
    }
    expect(await stand.prisma.session.count({ where: { userId } })).toBe(0);
  },
  caseTimeout(2),
);

it.each([
  ['the sign-in', 'auth.two_factor_required'],
  ['the reset', 'auth.invalid_credentials'],
] as const)(
  'leaves no challenge of the old password when a two-factor sign-in and a reset meet and %s goes first (UL-811)',
  async (first, code) => {
    const userId = await createUser();
    await enableTwoFactorWithExpiredChallenge(userId);
    const token = tokenOf(await requestResetLetter());
    const signInOld = () => post('/auth/login', { email: EMAIL, password: INITIAL_PASSWORD });
    const reset = () => confirmToken(token, NEW_PASSWORD, { instance: 1 });

    const { oldLogin, confirmed } = await stand.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
        if (first === 'the sign-in') {
          const oldLogin = signInOld();
          await waitForBlocked(1);
          const confirmed = reset();
          await waitForBlocked(2);
          return { oldLogin, confirmed };
        }
        const confirmed = reset();
        await waitForBlocked(1);
        const oldLogin = signInOld();
        await waitForBlocked(2);
        return { oldLogin, confirmed };
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );

    expect((await confirmed).status).toBe(200);
    const refused = await oldLogin;
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ code });
    expect(
      await stand.prisma.twoFactorLoginChallenge.count({ where: { userId, consumedAt: null } }),
    ).toBe(0);
  },
  caseTimeout(3),
);

/** Signs in with the password and starts a two-factor recovery, as someone without the factor. */
async function startRecovery(
  userId: string,
  password: string,
): Promise<{ recoveryId: string; cancelToken: string }> {
  const challenged = await post('/auth/login', { email: EMAIL, password });
  const { twoFactorTicket } = LoginTwoFactorRequiredResponseSchema.parse(await challenged.json());
  const next = mailbox.nextMail();
  const requested = await post('/auth/login/two-factor/recovery', { ticket: twoFactorTicket });
  expect(requested.status).toBe(200);
  const cancelToken = /\/login\/two-factor\/recovery\/cancel#(\S+)/.exec((await next).text)?.[1];
  if (!cancelToken) throw new Error('Expected a cancel link in the recovery letter');
  const { id } = await stand.prisma.twoFactorRecovery.findFirstOrThrow({
    where: { userId, status: 'PENDING' },
  });
  return { recoveryId: id, cancelToken };
}

/** What the worker does with a recovery whose delay is over. */
async function completeDue(recoveryId: string): Promise<'completed' | 'cancelled' | 'skipped'> {
  return stand.apps[0]!.get(TwoFactorRecoveryService).complete(recoveryId);
}

const makeDue = (recoveryId: string) =>
  stand.prisma.twoFactorRecovery.update({
    where: { id: recoveryId },
    data: { executeAt: new Date(Date.now() - 1000) },
  });

it(
  'cancels a pending two-factor recovery, tells the owner and lets a new one start (UL-811)',
  async () => {
    const userId = await createUser({ locale: 'en' });
    await enableTwoFactorWithExpiredChallenge(userId);
    const { recoveryId, cancelToken } = await startRecovery(userId, INITIAL_PASSWORD);
    const queue = stand.apps[0]!.get<Queue>(getQueueToken(QUEUES.twoFactorRecovery));
    expect(await queue.getJob(completeRecoveryJobId(recoveryId))).toBeDefined();

    const token = tokenOf(await requestResetLetter());
    expect((await confirmToken(token, NEW_PASSWORD, { instance: 1 })).status).toBe(200);

    expect(
      await stand.prisma.twoFactorRecovery.findUniqueOrThrow({ where: { id: recoveryId } }),
    ).toMatchObject({ status: 'CANCELLED', finishedAt: expect.any(Date) as unknown });
    expect(
      await stand.prisma.auditLog.findFirstOrThrow({
        where: { targetId: recoveryId, action: 'two_factor.recovery_cancelled' },
      }),
    ).toMatchObject({ actorUserId: userId, reason: 'password_reset' });
    await waitFor(async () => {
      expect(await queue.getJob(completeRecoveryJobId(recoveryId))).toBeUndefined();
    });
    const notice = await mailbox.waitForLetter(
      (letter) => letter.idempotencyKey?.startsWith('password-changed/') === true,
      'the password-changed notice',
    );
    expect(notice.text).toContain('two-factor authentication stays on');

    // Neither a worker that still runs the job nor the links of the old letter turn 2FA off.
    await makeDue(recoveryId);
    await expect(completeDue(recoveryId)).resolves.toBe('skipped');
    const oldLink = await post('/auth/login/two-factor/recovery/cancel', { token: cancelToken });
    expect(await oldLink.json()).toEqual({ outcome: 'already_cancelled' });
    const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.totpEnabledAt).not.toBeNull();

    const again = await startRecovery(userId, NEW_PASSWORD);
    expect(again.recoveryId).not.toBe(recoveryId);
  },
  caseTimeout(3),
);

it(
  'cancels a recovery draft that the worker would activate later (UL-811)',
  async () => {
    const userId = await createUser();
    await enableTwoFactorWithExpiredChallenge(userId);
    const draft = await stand.prisma.twoFactorRecovery.create({
      data: {
        userId,
        cancelTokenHash: 'd'.repeat(64),
        draftTokenEncrypted: 'v1:sealed',
        totpGeneration: 0,
        executeAt: new Date(Date.now() + 60_000),
      },
    });

    const token = tokenOf(await requestResetLetter());
    expect((await confirmToken(token, NEW_PASSWORD)).status).toBe(200);

    const service = stand.apps[0]!.get(TwoFactorRecoveryService);
    await expect(service.activateConfirmedDraft(draft.id)).resolves.toBe('skipped');
    expect(
      await stand.prisma.twoFactorRecovery.findUniqueOrThrow({ where: { id: draft.id } }),
    ).toMatchObject({ status: 'CANCELLED', draftTokenEncrypted: null });
  },
  caseTimeout(1),
);

it.each([
  ['the worker', 'completed', 'COMPLETED'],
  ['the reset', 'skipped', 'CANCELLED'],
] as const)(
  'settles a reset and a recovery completing at the same moment when %s goes first (UL-811)',
  async (first, completion, status) => {
    const userId = await createUser();
    await enableTwoFactorWithExpiredChallenge(userId);
    const { recoveryId } = await startRecovery(userId, INITIAL_PASSWORD);
    const token = tokenOf(await requestResetLetter());
    await makeDue(recoveryId);
    const reset = () => confirmToken(token, NEW_PASSWORD, { instance: 1 });

    // Both have read the recovery or the token as live, and queue on the user row.
    const { completed, confirmed } = await stand.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
        if (first === 'the worker') {
          const completed = completeDue(recoveryId);
          await waitForBlocked(1);
          const confirmed = reset();
          await waitForBlocked(2);
          return { completed, confirmed };
        }
        const confirmed = reset();
        await waitForBlocked(1);
        const completed = completeDue(recoveryId);
        await waitForBlocked(2);
        return { completed, confirmed };
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );

    expect((await confirmed).status).toBe(200);
    expect(await completed).toBe(completion);
    const recovery = await stand.prisma.twoFactorRecovery.findUniqueOrThrow({
      where: { id: recoveryId },
    });
    expect(recovery.status).toBe(status);
    // A recovery that finished before the reset stays finished; a cancelled one changes nothing.
    const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.totpEnabledAt === null).toBe(status === 'COMPLETED');
    await expect(verify(user.passwordHash, NEW_PASSWORD)).resolves.toBe(true);
  },
  caseTimeout(3),
);

it('lets exactly one of two parallel confirms succeed', async () => {
  const userId = await createUser();
  const letter = await requestResetLetter();
  const token = tokenOf(letter);

  const [one, two] = await Promise.all([
    confirmToken(token, NEW_PASSWORD, { instance: 0 }),
    confirmToken(token, SECOND_PASSWORD, { instance: 1 }),
  ]);
  expect([one.status, two.status].sort()).toEqual([200, 410]);
  expect(
    await stand.prisma.passwordResetToken.count({ where: { userId, usedAt: { not: null } } }),
  ).toBe(1);
  const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
  const winners = await Promise.all([
    verify(user.passwordHash, NEW_PASSWORD),
    verify(user.passwordHash, SECOND_PASSWORD),
  ]);
  expect(winners.filter(Boolean)).toHaveLength(1);
});

it('limits reset letters per normalized address across both replicas', async () => {
  const variants = ['nobody@example.com', ' NOBODY@example.com', 'Nobody@Example.com '];
  const answers = await Promise.all(
    variants.map((email, index) =>
      post('/auth/password-reset/request', { email }, { instance: index % 2 }),
    ),
  );
  for (const response of answers) expect(response.status).toBe(202);

  const limited = await post(
    '/auth/password-reset/request',
    { email: 'nobody@example.com' },
    { instance: 1 },
  );
  expect(limited.status).toBe(429);
  const body = PasswordResetRateLimitResponseSchema.parse(await limited.json());
  expect(body.code).toBe('auth.too_many_password_reset_requests');
  expect(body.retryAfterSeconds).toBeGreaterThan(800);
  expect(limited.headers.get('retry-after')).toBe(String(body.retryAfterSeconds));

  // Another address from the same client is still served.
  expect((await post('/auth/password-reset/request', { email: 'other@example.com' })).status).toBe(
    202,
  );
});

it('limits reset letters per client across both replicas', async () => {
  const answers = await Promise.all(
    Array.from({ length: 10 }, (_, index) =>
      post(
        '/auth/password-reset/request',
        { email: `user-${String(index)}@example.com` },
        { instance: index % 2 },
      ),
    ),
  );
  for (const response of answers) expect(response.status).toBe(202);

  const limited = await post('/auth/password-reset/request', { email: 'user-10@example.com' });
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({ code: 'auth.too_many_password_reset_requests' });
});

it('limits confirm attempts per client across both replicas', async () => {
  const answers = await Promise.all(
    Array.from({ length: 31 }, (_, index) =>
      confirmToken(
        // Distinct valid-format unknown tokens: the cheap hash precheck, not Argon2, answers them.
        String(index).padStart(2, '0') + 'X'.repeat(41),
        NEW_PASSWORD,
        { instance: index % 2 },
      ),
    ),
  );
  const statuses = answers.map((response) => response.status).sort((a, b) => a - b);
  expect(statuses.filter((status) => status === 410)).toHaveLength(30);
  expect(statuses.filter((status) => status === 429)).toHaveLength(1);
  const limited = answers.find((response) => response.status === 429)!;
  expect(await limited.json()).toMatchObject({ code: 'auth.too_many_password_reset_attempts' });
  expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
});
