// Passwordless sign-in by an emailed link or code (UL-458) on real Postgres and Redis, with two api
// replicas: issuing, the same answer for unknown addresses, link and code sign-in, single use,
// expiry, superseding, the wrong-code limit and the Redis rate limits both replicas share.
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import {
  EmailLinkRateLimitResponseSchema,
  EmailLinkRequestResponseSchema,
  LoginResponseSchema,
  LoginTwoFactorRequiredResponseSchema,
} from '@app/contracts';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseTwoFactorKeyRing, type TwoFactorKeyRing } from '../../src/core/config/env.js';
import { LogMailTransport } from '../../src/core/mail/log.transport.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { SessionIssuer } from '../../src/modules/auth/session/session-issuer.js';
import { encryptTotpSecret } from '../../src/modules/auth/two-factor/two-factor.secrets.js';
import { totpAt } from '../../src/modules/auth/two-factor/totp.js';
import type { MailMessage } from '../../src/core/mail/mail.types.js';
import { createMailbox } from './support/mail.js';
import { useStand } from './support/stand.js';
import { caseTimeout } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });

// Every letter either replica sends, in order.
const mailbox = createMailbox();
const { letters } = mailbox;
const send = vi.spyOn(LogMailTransport.prototype, 'send').mockImplementation(mailbox.capture);
// Every log line, to prove that no token, code or address is written.
const logged: string[] = [];
const logSpies = (['log', 'warn', 'error'] as const).map((level) =>
  vi.spyOn(Logger.prototype, level).mockImplementation((message: unknown) => {
    logged.push(String(message));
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
    for (const letter of letters) {
      expect(line).not.toContain(tokenOf(letter));
      expect(line).not.toContain(codeOf(letter));
    }
  }
});

const EMAIL = 'ada@example.com';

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

async function createUser(
  email = EMAIL,
  deactivated = false,
  locale: 'en' | 'ru' | null = null,
): Promise<string> {
  const user = await stand.prisma.user.create({
    data: {
      name: 'Ada',
      email,
      passwordHash: '!',
      deactivatedAt: deactivated ? new Date() : null,
      locale,
    },
  });
  return user.id;
}

/** Requests a letter and waits until the transport got it (it is sent after the answer). */
async function requestLetter(
  email = EMAIL,
  options: { instance?: number; headers?: Record<string, string> } = {},
): Promise<MailMessage> {
  const before = letters.length;
  const next = mailbox.nextMail();
  const response = await post('/auth/email-link', { email }, options);
  expect(response.status).toBe(202);
  const letter = await next;
  expect(letters.length).toBe(before + 1);
  return letter;
}

function tokenOf(letter: MailMessage): string {
  const token = /\/login\/link(?:\?[^#\s]*)?#([A-Za-z0-9_-]{43})/.exec(letter.text)?.[1];
  if (!token) throw new Error('Expected a link with a token in the letter');
  return token;
}

function codeOf(letter: MailMessage): string {
  const code = /^(\d{6})$/m.exec(letter.text)?.[1];
  if (!code) throw new Error('Expected a 6-digit code in the letter');
  return code;
}

async function expectInvalid(response: Response): Promise<void> {
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: 'auth.email_link_invalid' });
}

async function expectSession(response: Response): Promise<string> {
  expect(response.status).toBe(200);
  const { accessToken } = LoginResponseSchema.parse(await response.json());
  const cookie = response.headers.get('set-cookie') ?? '';
  expect(cookie).toMatch(/^refresh_token=[^;]+; HttpOnly; SameSite=Strict; Path=\/api\/auth/);

  // An ordinary session: the guard accepts the access token, refresh rotates the cookie.
  const me = await fetch(await url('/auth/me', 1), {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  expect(me.status).toBe(200);
  const refresh = await fetch(await url('/auth/refresh', 1), {
    method: 'POST',
    headers: { cookie: cookie.split(';')[0]! },
  });
  expect(refresh.status).toBe(200);
  return accessToken;
}

it('answers the same for a registered and an unknown address, and mails only the first', async () => {
  const userId = await createUser();

  const startedUnknown = Date.now();
  const unknown = await post('/auth/email-link', { email: 'nobody@example.com' });
  const unknownMs = Date.now() - startedUnknown;
  const startedKnown = Date.now();
  const known = await post('/auth/email-link', { email: ' Ada@Example.com ' }, { instance: 1 });
  const knownMs = Date.now() - startedKnown;

  expect(unknown.status).toBe(202);
  expect(known.status).toBe(202);
  const unknownBody: unknown = await unknown.json();
  expect(await known.json()).toEqual(unknownBody);
  expect(EmailLinkRequestResponseSchema.parse(unknownBody)).toEqual({ expiresInMinutes: 15 });
  expect(unknownMs).toBeGreaterThanOrEqual(390);
  expect(knownMs).toBeGreaterThanOrEqual(390);

  await mailbox.waitForCount(1);
  expect(letters).toHaveLength(1);
  const letter = letters[0]!;
  // To the address as stored, not as typed.
  expect(letter.to).toBe('ada@example.com');
  expect(letter.subject).toContain(codeOf(letter));
  expect(letter.html).toContain(`#${tokenOf(letter)}`);

  // Only hashes are stored, with the request's client.
  const [row] = await stand.prisma.signInLink.findMany({ where: { userId } });
  expect(row).toBeDefined();
  expect(row!.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  expect(row!.tokenHash).not.toContain(tokenOf(letter));
  expect(row!.codeHash).toMatch(/^[0-9a-f]{64}$/);
  expect(row!.requestIp).toBe('127.0.0.1');
  expect(row!.expiresAt.getTime() - row!.createdAt.getTime()).toBe(15 * 60_000);
  expect(await stand.prisma.signInLink.count()).toBe(1);
});

it('sends no letter to a deactivated account', async () => {
  await createUser(EMAIL, true);
  expect((await post('/auth/email-link', { email: EMAIL })).status).toBe(202);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(letters).toHaveLength(0);
});

const TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

function twoFactorKeyRing(): TwoFactorKeyRing {
  const keyRing = parseTwoFactorKeyRing(process.env.TWO_FACTOR_ENCRYPTION_KEYS ?? '');
  if (!keyRing) throw new Error('The integration stand needs TWO_FACTOR_ENCRYPTION_KEYS');
  return keyRing;
}

function currentTotp(): string {
  return totpAt(TOTP_SECRET, Math.floor(Date.now() / 1000 / 30));
}

function wrongTotp(): string {
  const valid = new Set(
    [-1, 0, 1].map((offset) => totpAt(TOTP_SECRET, Math.floor(Date.now() / 1000 / 30) + offset)),
  );
  for (let value = 0; value < 1_000_000; value += 1) {
    const candidate = String(value).padStart(6, '0');
    if (!valid.has(candidate)) return candidate;
  }
  throw new Error('unreachable');
}

async function enableTwoFactor(userId: string): Promise<void> {
  await stand.prisma.user.update({
    where: { id: userId },
    data: {
      emailVerifiedAt: new Date(),
      totpSecretEncrypted: encryptTotpSecret(TOTP_SECRET, twoFactorKeyRing()),
      totpEnabledAt: new Date(),
    },
  });
}

it.each(['token', 'code'] as const)(
  'requires the second factor for a two-factor account and starts no session without it (%s)',
  async (via) => {
    const userId = await createUser();
    await enableTwoFactor(userId);
    const letter = await requestLetterWithNext(INVITE_NEXT);
    const proof =
      via === 'token' ? { token: tokenOf(letter) } : { email: EMAIL, code: codeOf(letter) };

    const challenged = await post('/auth/email-link/verify', proof, { instance: 1 });
    expect(challenged.status).toBe(401);
    expect(challenged.headers.get('set-cookie')).toBeNull();
    // The schema strips unknown keys, so the raw body is what proves the invite path stayed hidden.
    const challengedBody: unknown = await challenged.json();
    expect(challengedBody).not.toHaveProperty('next');
    const challenge = LoginTwoFactorRequiredResponseSchema.parse(challengedBody);
    expect(await stand.prisma.session.count({ where: { userId } })).toBe(0);
    const row = await stand.prisma.twoFactorLoginChallenge.findFirstOrThrow({
      where: { userId },
    });
    expect(row.kind).toBe('EMAIL_LINK');
    expect(row.passwordHash).toBeNull();
    // An invite address is a bearer secret: it stays server-side until the second factor passes.
    expect(row.nextPath).toBe(INVITE_NEXT);

    const badFactor = await post('/auth/login/two-factor', {
      ticket: challenge.twoFactorTicket,
      code: wrongTotp(),
    });
    expect(badFactor.status).toBe(401);
    expect(await stand.prisma.session.count({ where: { userId } })).toBe(0);

    const completed = await post('/auth/login/two-factor', {
      ticket: challenge.twoFactorTicket,
      code: currentTotp(),
    });
    const completedBody = LoginResponseSchema.parse(await completed.clone().json());
    await expectSession(completed);
    expect(completedBody.next).toBe(INVITE_NEXT);
    expect(await stand.prisma.session.count({ where: { userId } })).toBe(1);
    expect(await stand.prisma.twoFactorLoginChallenge.count({ where: { userId } })).toBe(0);

    // The link was already spent by the first step; neither form of it can mint another challenge.
    await expectInvalid(await post('/auth/email-link/verify', { token: tokenOf(letter) }));
    await expectInvalid(
      await post('/auth/email-link/verify', { email: EMAIL, code: codeOf(letter) }),
    );
  },
);

it('signs in by the link once, on either replica, and confirms the address', async () => {
  const userId = await createUser();
  const letter = await requestLetter();

  await expectSession(
    await post('/auth/email-link/verify', { token: tokenOf(letter) }, { instance: 1 }),
  );
  const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
  expect(user.emailVerifiedAt).toBeInstanceOf(Date);

  await expectInvalid(await post('/auth/email-link/verify', { token: tokenOf(letter) }));
  await expectInvalid(
    await post('/auth/email-link/verify', { email: EMAIL, code: codeOf(letter) }),
  );
});

it('drops access planted before the first proof and still starts the owner’s session', async () => {
  const userId = await createUser();
  await stand.prisma.user.update({
    where: { id: userId },
    data: {
      passwordHash: '$argon2id$planted-before-proof',
      totpSecretEncrypted: encryptTotpSecret(TOTP_SECRET, twoFactorKeyRing()),
      totpEnabledAt: new Date(),
    },
  });
  await stand.prisma.twoFactorBackupCode.create({
    data: { userId, codeHash: 'planted-backup-code' },
  });
  const plantedSession = await stand.prisma.session.create({
    data: {
      id: randomUUID(),
      userId,
      refreshTokenHash: 'planted',
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  const letter = await requestLetter();

  await expectSession(await post('/auth/email-link/verify', { token: tokenOf(letter) }));

  const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
  expect(user.emailVerifiedAt).toBeInstanceOf(Date);
  expect(user.passwordHash).toBe('!');
  expect(user.totpSecretEncrypted).toBeNull();
  expect(user.totpEnabledAt).toBeNull();
  expect(await stand.prisma.twoFactorBackupCode.count({ where: { userId } })).toBe(0);
  expect(await stand.prisma.twoFactorLoginChallenge.count({ where: { userId } })).toBe(0);
  const oldSession = await stand.prisma.session.findUniqueOrThrow({
    where: { id: plantedSession.id },
  });
  expect(oldSession.revokedAt).toBeInstanceOf(Date);
  const active = await stand.prisma.session.findMany({
    where: { userId, revokedAt: null },
  });
  expect(active).toHaveLength(1);
  expect(active[0]!.id).not.toBe(plantedSession.id);
});

it('spends a link once when its token and code arrive at the same time on two replicas', async () => {
  const userId = await createUser();
  const letter = await requestLetter();

  const responses = await Promise.all([
    post('/auth/email-link/verify', { token: tokenOf(letter) }, { instance: 0 }),
    post('/auth/email-link/verify', { email: EMAIL, code: codeOf(letter) }, { instance: 1 }),
  ]);
  expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
  expect(await stand.prisma.session.count({ where: { userId } })).toBe(1);
});

const INVITE_NEXT = '/invite/0123456789abcdef-secret-invite-token';

/** Requests a letter that remembers `next`, and waits for it. */
async function requestLetterWithNext(next: string, instance = 0): Promise<MailMessage> {
  const before = letters.length;
  const letter = mailbox.nextMail();
  const response = await post('/auth/email-link', { email: EMAIL, next }, { instance });
  expect(response.status).toBe(202);
  const received = await letter;
  expect(letters.length).toBe(before + 1);
  return received;
}

it('keeps an invite return address with the link and returns it after the link', async () => {
  await createUser();
  const letter = await requestLetterWithNext(INVITE_NEXT);

  // The address with its invite token is in neither the letter nor the link.
  for (const body of [letter.text, letter.html]) expect(body).not.toContain('invite');
  expect(letter.text).toMatch(/\/login\/link#[A-Za-z0-9_-]{43}\n/);
  const [row] = await stand.prisma.signInLink.findMany();
  expect(row!.nextPath).toBe(INVITE_NEXT);

  const response = await post(
    '/auth/email-link/verify',
    { token: tokenOf(letter) },
    { instance: 1 },
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ next: INVITE_NEXT });
});

it('returns the invite return address after the code too', async () => {
  await createUser();
  const letter = await requestLetterWithNext(INVITE_NEXT, 1);

  const response = await post('/auth/email-link/verify', { email: EMAIL, code: codeOf(letter) });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ next: INVITE_NEXT });
});

it('answers without a return address when none was asked for', async () => {
  await createUser();
  const letter = await requestLetter();
  const response = await post('/auth/email-link/verify', { token: tokenOf(letter) });
  expect(response.status).toBe(200);
  expect(await response.json()).not.toHaveProperty('next');
});

it('refuses another site as the return address and drops a login page', async () => {
  await createUser();
  for (const next of ['//evil.example', 'https://evil.example/x', '/\\evil.example']) {
    const response = await post('/auth/email-link', { email: EMAIL, next });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'validation.failed' });
  }
  expect(letters).toHaveLength(0);

  // Well-formed but no destination: the letter goes out, verify answers without `next`.
  const letter = await requestLetterWithNext('/login/link');
  expect((await stand.prisma.signInLink.findFirstOrThrow()).nextPath).toBeNull();
  const response = await post('/auth/email-link/verify', { token: tokenOf(letter) });
  expect(await response.json()).not.toHaveProperty('next');
});

it.each(['token', 'code'] as const)(
  'leaves the link usable when the session cannot be written (%s)',
  async (via) => {
    const userId = await createUser();
    const letter = await requestLetter();
    const proof =
      via === 'token' ? { token: tokenOf(letter) } : { email: EMAIL, code: codeOf(letter) };

    // A sessions row with a fixed id exists already: the next insert with that id fails.
    const takenId = randomUUID();
    await stand.prisma.session.create({
      data: {
        id: takenId,
        userId: DEFAULT_AUTHOR_ID,
        refreshTokenHash: 'taken',
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const prepare = SessionIssuer.prototype.prepare;
    const clash = vi.spyOn(SessionIssuer.prototype, 'prepare').mockImplementation(async function (
      this: SessionIssuer,
      ...args
    ) {
      const prepared = await prepare.apply(this, args);
      return { ...prepared, row: { ...prepared.row, id: takenId } };
    });
    try {
      expect((await post('/auth/email-link/verify', proof)).status).toBe(500);
    } finally {
      clash.mockRestore();
    }

    const [link] = await stand.prisma.signInLink.findMany({ where: { userId } });
    expect(link!.usedAt).toBeNull();
    const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.emailVerifiedAt).toBeNull();
    expect(await stand.prisma.session.count({ where: { userId } })).toBe(0);

    // The same letter works on retry, and exactly one session starts.
    const retry = await post('/auth/email-link/verify', proof, { instance: 1 });
    expect(retry.status).toBe(200);
    expect(await stand.prisma.session.count({ where: { userId } })).toBe(1);
  },
);

it('signs in by the code once', async () => {
  await createUser();
  const letter = await requestLetter();

  await expectSession(
    await post('/auth/email-link/verify', { email: 'ADA@example.com', code: codeOf(letter) }),
  );
  await expectInvalid(
    await post('/auth/email-link/verify', { email: EMAIL, code: codeOf(letter) }, { instance: 1 }),
  );
  await expectInvalid(await post('/auth/email-link/verify', { token: tokenOf(letter) }));
});

it('refuses an expired link and its code', async () => {
  await createUser();
  const letter = await requestLetter();
  await stand.prisma.signInLink.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });

  await expectInvalid(await post('/auth/email-link/verify', { token: tokenOf(letter) }));
  await expectInvalid(
    await post('/auth/email-link/verify', { email: EMAIL, code: codeOf(letter) }),
  );
});

it(
  'replaces the previous letter with a new one',
  async () => {
    const userId = await createUser();
    const first = await requestLetter();
    const second = await requestLetter(EMAIL, { instance: 1 });

    expect(tokenOf(second)).not.toBe(tokenOf(first));
    await expectInvalid(await post('/auth/email-link/verify', { token: tokenOf(first) }));
    await expectSession(await post('/auth/email-link/verify', { token: tokenOf(second) }));
    const rows = await stand.prisma.signInLink.findMany({ where: { userId } });
    expect(rows.filter((row) => row.usedAt === null && row.supersededAt === null)).toHaveLength(0);
  },
  caseTimeout(2),
);

it('refuses unknown tokens and a code for an unknown address with the same error', async () => {
  await expectInvalid(await post('/auth/email-link/verify', { token: 'A'.repeat(43) }));
  await expectInvalid(
    await post('/auth/email-link/verify', { email: 'nobody@example.com', code: '123456' }),
  );
});

it('kills the code after five wrong tries but keeps the link working', async () => {
  await createUser();
  const letter = await requestLetter();
  const code = codeOf(letter);
  const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');

  for (let attempt = 0; attempt < 5; attempt++) {
    await expectInvalid(
      await post(
        '/auth/email-link/verify',
        { email: EMAIL, code: wrong },
        { instance: attempt % 2 },
      ),
    );
  }
  await expectInvalid(await post('/auth/email-link/verify', { email: EMAIL, code }));
  await expectSession(await post('/auth/email-link/verify', { token: tokenOf(letter) }));
});

it(
  'writes the letter in the language of the request when the account has none saved',
  async () => {
    await createUser();
    const russian = await requestLetter(EMAIL, {
      headers: { 'accept-language': 'ru-RU,ru;q=0.9' },
    });
    expect(russian.subject).toContain('код для входа');
    expect(russian.text).toContain('действуют 15 минут');
    expect(russian.html).toContain('lang="ru"');

    const english = await requestLetter(EMAIL, { headers: { 'accept-language': 'de, en;q=0.5' } });
    expect(english.subject).toContain('sign-in code');
  },
  caseTimeout(2),
);

it('writes the letter in the recipient’s saved language, whatever the request’s (UL-451)', async () => {
  await createUser(EMAIL, false, 'ru');
  const letter = await requestLetter(EMAIL, { headers: { 'accept-language': 'en-US,en' } });
  expect(letter.subject).toContain('код для входа');
  expect(letter.html).toContain('lang="ru"');
});

it(
  'saves the language of the first sign-in by the link for an account without one',
  async () => {
    const userId = await createUser();
    const letter = await requestLetter();
    await expectSession(
      await post(
        '/auth/email-link/verify',
        { token: tokenOf(letter) },
        { headers: { 'accept-language': 'ru' } },
      ),
    );
    await expect(
      stand.prisma.user.findUniqueOrThrow({ where: { id: userId } }),
    ).resolves.toMatchObject({ locale: 'ru' });

    // A saved choice stays.
    const next = await requestLetter();
    await expectSession(
      await post(
        '/auth/email-link/verify',
        { email: EMAIL, code: codeOf(next) },
        { headers: { 'accept-language': 'en' } },
      ),
    );
    await expect(
      stand.prisma.user.findUniqueOrThrow({ where: { id: userId } }),
    ).resolves.toMatchObject({ locale: 'ru' });
  },
  caseTimeout(2),
);

it('limits letters per address across both replicas, unknown addresses included', async () => {
  for (const instance of [0, 1, 0]) {
    expect(
      (await post('/auth/email-link', { email: 'nobody@example.com' }, { instance })).status,
    ).toBe(202);
  }
  const limited = await post('/auth/email-link', { email: 'NOBODY@example.com' }, { instance: 1 });
  expect(limited.status).toBe(429);
  const body = EmailLinkRateLimitResponseSchema.parse(await limited.json());
  expect(body.code).toBe('auth.too_many_email_link_requests');
  expect(body.retryAfterSeconds).toBeGreaterThan(800);
  expect(limited.headers.get('retry-after')).toBe(String(body.retryAfterSeconds));

  // Another address from the same client is still served.
  expect((await post('/auth/email-link', { email: 'other@example.com' })).status).toBe(202);
});

it('limits letters per client across both replicas', async () => {
  for (let index = 0; index < 10; index++) {
    const response = await post(
      '/auth/email-link',
      { email: `user-${String(index)}@example.com` },
      { instance: index % 2 },
    );
    expect(response.status).toBe(202);
  }
  const limited = await post('/auth/email-link', { email: 'user-10@example.com' });
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({ code: 'auth.too_many_email_link_requests' });
});

it('limits sign-in tries per client across both replicas', async () => {
  for (let attempt = 0; attempt < 30; attempt++) {
    await expectInvalid(
      await post('/auth/email-link/verify', { token: 'B'.repeat(43) }, { instance: attempt % 2 }),
    );
  }
  const limited = await post('/auth/email-link/verify', { email: EMAIL, code: '123456' });
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({ code: 'auth.too_many_email_link_attempts' });
  expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);
});

it('rejects malformed bodies by the contract', async () => {
  for (const body of [{ email: 'not-an-address' }, {}]) {
    const response = await post('/auth/email-link', body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'validation.failed' });
  }
  const verify = await post('/auth/email-link/verify', { email: EMAIL, code: '12345' });
  expect(verify.status).toBe(400);
  expect(await verify.json()).toMatchObject({ code: 'validation.failed' });
});
