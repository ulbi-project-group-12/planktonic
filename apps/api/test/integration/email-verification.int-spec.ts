// Email confirmation at registration (UL-158) on real Postgres and Redis, with two api replicas:
// the first letter and token of registration, single use, expiry, superseding on resend, the
// resend rate limits both replicas share, the access gate of an unconfirmed account on REST and
// the socket, and the rule that no log line carries a secret.
import { Logger } from '@nestjs/common';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LogMailTransport } from '../../src/core/mail/log.transport.js';
import { bucketKey } from '../../src/core/rate-limit/rate-limit.store.js';
import type { MailMessage } from '../../src/core/mail/mail.types.js';
import { accessToken } from './support/http.js';
import { createMailbox } from './support/mail.js';
import { useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });

// Every letter either replica sends, in order.
const mailbox = createMailbox();
const { letters } = mailbox;
const send = vi.spyOn(LogMailTransport.prototype, 'send').mockImplementation(mailbox.capture);
// Every log line, to prove that no token or address is written.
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
    // Every token a letter carries (confirmation or sign-in link) rides in a URL fragment.
    for (const letter of letters) {
      for (const [, token] of letter.text.matchAll(/#([A-Za-z0-9_-]{43})/g)) {
        expect(line).not.toContain(token);
      }
    }
  }
});

const EMAIL = 'ada@example.com';
const PASSWORD = 'example-passphrase';

async function url(path: string, instance = 0): Promise<string> {
  return `${await stand.apps[instance]!.getUrl()}/api${path}`;
}

async function post(
  path: string,
  body?: unknown,
  { instance = 0, token }: { instance?: number; token?: string } = {},
): Promise<Response> {
  return fetch(await url(path, instance), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function get(path: string, token: string, instance = 0): Promise<Response> {
  return fetch(await url(path, instance), { headers: { authorization: `Bearer ${token}` } });
}

/** Registers a user and waits for the confirmation letter (it is sent after the answer). */
async function registerUser(email = EMAIL): Promise<MailMessage> {
  const before = letters.length;
  const letter = mailbox.nextMail();
  const response = await post('/auth/register', {
    name: 'Ada',
    email,
    password: PASSWORD,
    confirmPassword: PASSWORD,
  });
  expect(response.status).toBe(201);
  const received = await letter;
  expect(letters.length).toBe(before + 1);
  return received;
}

async function login(email = EMAIL): Promise<string> {
  const response = await post('/auth/login', { email, password: PASSWORD });
  expect(response.status).toBe(200);
  const { accessToken: token } = (await response.json()) as { accessToken: string };
  return token;
}

function tokenOf(letter: MailMessage): string {
  const token = /\/verify-email(?:\?[^#\s]*)?#([A-Za-z0-9_-]{43})/.exec(letter.text)?.[1];
  if (!token) throw new Error('Expected a link with a token in the letter');
  return token;
}

async function userRow(email = EMAIL) {
  return stand.prisma.user.findFirstOrThrow({ where: { email } });
}

it('writes the first token with the registration and mails its link, storing only the hash', async () => {
  const letter = await registerUser();

  expect(letter.to).toBe(EMAIL);
  expect(letter.html).toContain(`#${tokenOf(letter)}`);
  const user = await userRow();
  expect(user.emailVerifiedAt).toBeNull();
  const [row] = await stand.prisma.emailVerification.findMany({ where: { userId: user.id } });
  expect(row).toBeDefined();
  expect(row!.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  expect(row!.tokenHash).not.toContain(tokenOf(letter));
  expect(row!.requestIp).toBe('127.0.0.1');
  // createdAt is the database clock and expiresAt the application's, a few milliseconds apart.
  const lifetimeMs = row!.expiresAt.getTime() - row!.createdAt.getTime();
  expect(lifetimeMs).toBeGreaterThan(24 * 60 * 60 * 1000 - 60_000);
  expect(lifetimeMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
  expect(await stand.prisma.emailVerification.count()).toBe(1);
});

it('confirms the address once, then answers 409, and 410 for an unknown token', async () => {
  const letter = await registerUser();
  const token = tokenOf(letter);

  const confirmed = await post('/auth/verify-email', { token }, { instance: 1 });
  expect(confirmed.status).toBe(200);
  expect(await confirmed.json()).toEqual({ status: 'confirmed' });
  expect((await userRow()).emailVerifiedAt).toBeInstanceOf(Date);

  const used = await post('/auth/verify-email', { token });
  expect(used.status).toBe(409);
  expect(await used.json()).toMatchObject({ code: 'auth.email_verification_used' });

  const unknown = await post('/auth/verify-email', { token: 'B'.repeat(42) + '_' });
  expect(unknown.status).toBe(410);
  expect(await unknown.json()).toMatchObject({ code: 'auth.email_verification_invalid' });
});

it(
  'answers 409, not 410, to the loser of two concurrent uses of one token',
  async () => {
    const letter = await registerUser();
    const token = tokenOf(letter);
    const { id: userId } = await userRow();

    // Hold the user row, so both requests pass their first read (the token is still unused) and
    // queue on the lock: the deterministic version of a double click.
    const [first, second] = await stand.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
        const requests = [
          post('/auth/verify-email', { token }, { instance: 0 }),
          post('/auth/verify-email', { token }, { instance: 1 }),
        ];
        await waitFor(async () => {
          // The second request queues behind the first on the row lock, not behind us, so count
          // every blocked backend of this database rather than the ones we block directly.
          const [blocked] = await stand.prisma.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
          expect(blocked?.waiting).toBe(2);
        });
        return requests;
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );

    const statuses = (await Promise.all([first!, second!])).map((response) => response.status);
    expect(statuses.sort()).toEqual([200, 409]);
    expect((await userRow()).emailVerifiedAt).toBeInstanceOf(Date);
  },
  caseTimeout(2),
);

it('answers 410 for an expired token', async () => {
  const letter = await registerUser();
  await stand.prisma.emailVerification.updateMany({
    data: { expiresAt: new Date(Date.now() - 1000) },
  });

  const response = await post('/auth/verify-email', { token: tokenOf(letter) });
  expect(response.status).toBe(410);
  expect((await userRow()).emailVerifiedAt).toBeNull();
});

it(
  'supersedes the previous letter on resend: only the newest token confirms',
  async () => {
    const first = await registerUser();
    const session = await login();

    const before = letters.length;
    const next = mailbox.nextMail();
    const resent = await post('/auth/verify-email/resend', undefined, { token: session });
    expect(resent.status).toBe(202);
    expect(await resent.json()).toEqual({ resendAfterSeconds: 60 });
    const second = await next;
    expect(letters.length).toBe(before + 1);

    const stale = await post('/auth/verify-email', { token: tokenOf(first) });
    expect(stale.status).toBe(410);
    const fresh = await post('/auth/verify-email', { token: tokenOf(second) }, { instance: 1 });
    expect(fresh.status).toBe(200);

    const rows = await stand.prisma.emailVerification.findMany({ orderBy: { createdAt: 'asc' } });
    expect(rows).toHaveLength(2);
    expect(rows[0]!.supersededAt).toBeInstanceOf(Date);
    expect(rows[1]!.usedAt).toBeInstanceOf(Date);
  },
  caseTimeout(2),
);

it(
  'limits resends per account across both replicas, with the wait in body and header',
  async () => {
    await registerUser();
    const session = await login();

    // Three per fifteen minutes per account; the refusals themselves cost nothing.
    const before = letters.length;
    for (const instance of [0, 1, 0]) {
      const response = await post('/auth/verify-email/resend', undefined, {
        token: session,
        instance,
      });
      expect(response.status).toBe(202);
    }
    // The sends finish after their 202 answers; do not let a late letter leak into the next test.
    await mailbox.waitForCount(before + 3);
    expect(letters.length).toBe(before + 3);
    const limited = await post('/auth/verify-email/resend', undefined, {
      token: session,
      instance: 1,
    });
    expect(limited.status).toBe(429);
    const body = (await limited.json()) as { code: string; retryAfterSeconds: number };
    expect(body.code).toBe('auth.too_many_email_verification_requests');
    expect(body.retryAfterSeconds).toBeGreaterThan(0);
    expect(limited.headers.get('retry-after')).toBe(String(body.retryAfterSeconds));
  },
  caseTimeout(2),
);

it('sends no letter on resend once the address is confirmed, but still answers 202', async () => {
  const letter = await registerUser();
  const session = await login();
  expect((await post('/auth/verify-email', { token: tokenOf(letter) })).status).toBe(200);
  // Confirming keeps the session (UL-468), so the same tab asks for another letter.

  const before = letters.length;
  const response = await post('/auth/verify-email/resend', undefined, { token: session });
  expect(response.status).toBe(202);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(letters.length).toBe(before);
  expect(
    await stand.prisma.emailVerification.count({ where: { usedAt: null, supersededAt: null } }),
  ).toBe(0);
});

it('gates an unconfirmed account on REST and the socket, and the same token passes after the link', async () => {
  const letter = await registerUser();
  const session = await login();

  // The profile and the resend route answer: the confirmation screen needs them.
  const me = await get('/auth/me', session);
  expect(me.status).toBe(200);
  expect(await me.json()).toMatchObject({ emailVerified: false });

  // Everything else is closed, on either replica.
  for (const instance of [0, 1]) {
    const workspaces = await get('/workspaces', session, instance);
    expect(workspaces.status).toBe(403);
    expect(await workspaces.json()).toMatchObject({ code: 'auth.email_not_verified' });
  }

  // The socket refuses the handshake the same way.
  const refusal = await stand.refused(stand.apps[0]!, 'unverified', {
    token: session,
  });
  expect(refusal.data).toEqual({ code: 'auth.email_not_verified' });

  // Confirming the registration letter affirms this registration (UL-468): the same session now
  // passes the gate on REST and the socket, on either replica.
  expect((await post('/auth/verify-email', { token: tokenOf(letter) })).status).toBe(200);
  for (const instance of [0, 1]) {
    expect((await get('/workspaces', session, instance)).status).toBe(200);
  }
  const socket = await stand.connect(stand.apps[0]!, 'verified', { token: session });
  expect(socket.connected).toBe(true);
});

it('keeps the password and sessions when the registration letter is confirmed (UL-468)', async () => {
  const letter = await registerUser();
  const session = await login();

  expect((await post('/auth/verify-email', { token: tokenOf(letter) })).status).toBe(200);

  const user = await userRow();
  expect(user.emailVerifiedAt).toBeInstanceOf(Date);
  expect(user.passwordHash).toMatch(/^\$argon2id\$/);
  expect(await stand.prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(1);
  const me = await get('/auth/me', session);
  expect(me.status).toBe(200);
  expect(await me.json()).toMatchObject({ emailVerified: true });
  // The password still signs in, and the new session passes the gate.
  const fresh = await login();
  expect((await get('/workspaces', fresh)).status).toBe(200);
});

/** Requests a sign-in letter (UL-458) for EMAIL and returns its link token. */
async function emailLinkToken(): Promise<string> {
  const before = letters.length;
  const next = mailbox.nextMail();
  expect((await post('/auth/email-link', { email: EMAIL })).status).toBe(202);
  const letter = await next;
  expect(letters.length).toBe(before + 1);
  const token = /\/login\/link#([A-Za-z0-9_-]{43})/.exec(letter.text)?.[1];
  expect(token).toBeDefined();
  return token!;
}

it(
  'drops a registrant’s password and sessions at the owner’s first email-link sign-in',
  async () => {
    // Someone registers the owner's address with their own password; the registration letter
    // reaches the owner, who never confirms it, and signs in by email link instead.
    await registerUser();
    const planted = await login();

    const response = await post('/auth/email-link/verify', { token: await emailLinkToken() });
    expect(response.status).toBe(200);
    const { accessToken: owner } = (await response.json()) as { accessToken: string };

    const user = await userRow();
    expect(user.emailVerifiedAt).toBeInstanceOf(Date);
    expect(user.passwordHash).toBe('!');
    expect((await get('/auth/me', planted)).status).toBe(401);
    expect((await post('/auth/login', { email: EMAIL, password: PASSWORD })).status).toBe(401);
    expect((await get('/workspaces', owner)).status).toBe(200);
    expect(await stand.prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(
      1,
    );
  },
  caseTimeout(2),
);

it(
  'sweeps nothing at an email-link sign-in after the registration letter was confirmed',
  async () => {
    const letter = await registerUser();
    const session = await login();
    expect((await post('/auth/verify-email', { token: tokenOf(letter) })).status).toBe(200);

    const response = await post('/auth/email-link/verify', { token: await emailLinkToken() });
    expect(response.status).toBe(200);

    const user = await userRow();
    expect(user.passwordHash).toMatch(/^\$argon2id\$/);
    expect((await get('/workspaces', session)).status).toBe(200);
    expect(await stand.prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(
      2,
    );
    expect((await post('/auth/login', { email: EMAIL, password: PASSWORD })).status).toBe(200);
  },
  caseTimeout(2),
);

it(
  'refuses a password login whose session would land after the first email-link sign-in dropped the password',
  async () => {
    await registerUser();
    const { id: userId } = await userRow();

    // Hold the user row, start a login (its argon2 check passes against the old hash, then its
    // session insert queues on the lock), and commit the sweep of the first email-link sign-in
    // meanwhile (UL-468): the deterministic version of that sign-in landing between the password
    // check and the insert.
    const login = await stand.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
        const pending = post('/auth/login', { email: EMAIL, password: PASSWORD });
        await waitFor(async () => {
          const [blocked] = await stand.prisma.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
          expect(blocked?.waiting).toBe(1);
        });
        await tx.user.update({
          where: { id: userId },
          data: { emailVerifiedAt: new Date(), passwordHash: '!' },
        });
        await tx.session.updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        // Wrapped: an async callback that returned the promise itself would wait for the login it
        // blocks.
        return { pending };
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );

    expect((await login.pending).status).toBe(401);
    expect(await stand.prisma.session.count({ where: { userId, revokedAt: null } })).toBe(0);
  },
  caseTimeout(2),
);

it(
  'creates no token when the registration conflicts, and the first letter is in the account language',
  async () => {
    await registerUser();
    const count = await stand.prisma.emailVerification.count();

    const conflict = await post('/auth/register', {
      name: 'Ada',
      email: ' ADA@example.com ',
      password: PASSWORD,
      confirmPassword: PASSWORD,
    });
    expect(conflict.status).toBe(409);
    expect(await stand.prisma.emailVerification.count()).toBe(count);

    // A registration in Russian gets the Russian letter (UL-451).
    const before = letters.length;
    const next = mailbox.nextMail();
    const response = await fetch(await url('/auth/register'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-language': 'ru-RU,ru;q=0.9' },
      body: JSON.stringify({
        name: 'Bob',
        email: 'bob@example.com',
        password: PASSWORD,
        confirmPassword: PASSWORD,
      }),
    });
    expect(response.status).toBe(201);
    const letter = await next;
    expect(letters.length).toBe(before + 1);
    expect(letter.subject).toContain('Подтвердите');
  },
  caseTimeout(2),
);

it('issues tokens even when sessions come from another replica', async () => {
  // The verification rows are shared state: a token written through one replica spends through
  // the other (the confirm above already proves it); this pins the login path of the gate.
  const letter = await registerUser();
  const session = await login();
  const token = await accessToken(stand.apps[1]!, (await userRow()).id);
  expect(token).not.toBe(session);
  // The freshly opened session of the same unconfirmed account is gated too.
  const workspaces = await get('/workspaces', token, 1);
  expect(workspaces.status).toBe(403);
  expect((await post('/auth/verify-email', { token: tokenOf(letter) })).status).toBe(200);
  // Confirming keeps every session of the registration (UL-468), on either replica.
  expect((await get('/workspaces', token, 1)).status).toBe(200);
  expect((await get('/workspaces', session, 0)).status).toBe(200);
});

it('creates the account without a first token or letter when the client letter quota is spent', async () => {
  // One slot remains in the shared IP window; the first registration takes it, the second does not.
  await stand.redis.set(
    // buckets() suffixes the scope with the window: this is the 15-minute one.
    bucketKey({
      scope: `email-verification:letters:ip:${String(15 * 60_000)}`,
      subject: '127.0.0.1',
    }),
    '9',
    { PX: 15 * 60_000 },
  );

  const first = await registerUser('first@example.com');
  expect(tokenOf(first)).toBeTruthy();
  const before = letters.length;

  const response = await post('/auth/register', {
    name: 'Ada',
    email: 'second@example.com',
    password: PASSWORD,
    confirmPassword: PASSWORD,
  });
  expect(response.status).toBe(201);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(letters.length).toBe(before);

  const second = await stand.prisma.user.findFirstOrThrow({
    where: { email: 'second@example.com' },
  });
  expect(second.emailVerifiedAt).toBeNull();
  expect(await stand.prisma.emailVerification.count({ where: { userId: second.id } })).toBe(0);
});
