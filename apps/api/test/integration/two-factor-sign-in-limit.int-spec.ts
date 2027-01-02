// The daily limit of failed second factors at sign-in (UL-924), on two api instances that share
// Redis: what counts, what is refused, and which ways in stay open once it is spent.
import {
  LoginResponseSchema,
  LoginTwoFactorRequiredResponseSchema,
  TwoFactorRateLimitResponseSchema,
  TwoFactorSetupConfirmResponseSchema,
  TwoFactorSetupStartResponseSchema,
} from '@app/contracts';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LogMailTransport } from '../../src/core/mail/log.transport.js';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import { totpAt } from '../../src/modules/auth/two-factor/totp.js';
import { TwoFactorService } from '../../src/modules/auth/two-factor/two-factor.service.js';
import { createMailbox } from './support/mail.js';
import { useStand } from './support/stand.js';
import { caseTimeout, WAIT, waitFor } from './support/wait.js';

const passwordBreach = vi
  .spyOn(PasswordBreachService.prototype, 'isBlocked')
  .mockResolvedValue(false);
afterAll(() => {
  passwordBreach.mockRestore();
});

// Every letter both instances send; the tests pick theirs by the address and the kind.
const mailbox = createMailbox();
const send = vi.spyOn(LogMailTransport.prototype, 'send');
afterAll(() => {
  send.mockRestore();
});
beforeEach(() => {
  mailbox.reset();
  send.mockImplementation(mailbox.capture);
});

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });
const password = 'two-factor-limit-passphrase';
const LIMIT = 20;
const DAY_SECONDS = 24 * 60 * 60;

async function post(path: string, body: unknown, token?: string, instance = 0): Promise<Response> {
  return fetch(`${await stand.apps[instance]!.getUrl()}/api/auth${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

const currentStep = () => Math.floor(Date.now() / 1000 / 30);

function wrongTotp(secret: string): string {
  const valid = new Set([-2, -1, 0, 1, 2].map((offset) => totpAt(secret, currentStep() + offset)));
  return ['000000', '111111', '222222', '333333', '444444', '555555'].find((c) => !valid.has(c))!;
}

interface Account {
  id: string;
  email: string;
  accessToken: string;
  secret: string;
  recoveryCodes: string[];
}

async function accountWithTwoFactor(): Promise<Account> {
  const email = `two-factor-limit-${crypto.randomUUID()}@example.com`;
  const registered = await post('/register', {
    name: 'Ada',
    email,
    password,
    confirmPassword: password,
  });
  expect(registered.status).toBe(201);
  const { id } = (await registered.json()) as { id: string };
  await stand.prisma.user.update({ where: { id }, data: { emailVerifiedAt: new Date() } });
  const { accessToken } = LoginResponseSchema.parse(
    await (await post('/login', { email, password })).json(),
  );
  expect((await post('/reauth', { password }, accessToken)).status).toBe(200);
  const { secret } = TwoFactorSetupStartResponseSchema.parse(
    await (await post('/two-factor/setup', {}, accessToken)).json(),
  );
  const confirmed = await post(
    '/two-factor/confirm',
    { code: totpAt(secret, currentStep()) },
    accessToken,
  );
  expect(confirmed.status).toBe(200);
  const { recoveryCodes } = TwoFactorSetupConfirmResponseSchema.parse(await confirmed.json());
  return { id, email, accessToken, secret, recoveryCodes };
}

/** What the end of the short sign-in window does: its counters are gone, the day's are not. */
async function endShortWindow(): Promise<void> {
  const keys = await stand.redis.keys('auth:login:*');
  if (keys.length > 0) await stand.redis.del(keys);
}

async function passwordTicket(email: string): Promise<string> {
  const challenged = await post('/login', { email, password });
  expect(challenged.status).toBe(401);
  return LoginTwoFactorRequiredResponseSchema.parse(await challenged.json()).twoFactorTicket;
}

/** A second-factor attempt that the short limit does not hold back. */
async function attempt(ticket: string, code: string, instance = 0): Promise<Response> {
  await endShortWindow();
  return post('/login/two-factor', { ticket, code }, undefined, instance);
}

async function fail(account: Account, times: number): Promise<void> {
  const ticket = await passwordTicket(account.email);
  for (let failure = 0; failure < times; failure += 1) {
    const response = await attempt(ticket, wrongTotp(account.secret), failure % 2);
    expect(response.status).toBe(401);
  }
}

/** Forgets the last accepted code, so the current one is not refused as already used. */
async function forgetUsedStep(id: string): Promise<void> {
  await stand.prisma.user.update({ where: { id }, data: { totpLastStep: null } });
}

describe('the daily limit of failed second factors at sign-in (UL-924)', () => {
  it('refuses failure 21 of the day on every instance and for every first factor', async () => {
    const account = await accountWithTwoFactor();
    await fail(account, LIMIT);

    const limited = await attempt(await passwordTicket(account.email), wrongTotp(account.secret));
    expect(limited.status).toBe(429);
    const body = TwoFactorRateLimitResponseSchema.parse(await limited.json());
    expect(body.retryAfterSeconds).toBeGreaterThan(DAY_SECONDS - 600);
    expect(body.retryAfterSeconds).toBeLessThanOrEqual(DAY_SECONDS);
    expect(limited.headers.get('retry-after')).toBe(String(body.retryAfterSeconds));

    // A right code gets the same answer, is not spent, and opens no session; also behind the
    // ticket of an external provider and on the other instance.
    await forgetUsedStep(account.id);
    const sessions = await stand.prisma.session.count({ where: { userId: account.id } });
    const external = await stand.apps[1]!.get(TwoFactorService).createExternalLoginChallenge(
      account.id,
    );
    const right = await attempt(external, totpAt(account.secret, currentStep()), 1);
    expect(right.status).toBe(429);
    expect(TwoFactorRateLimitResponseSchema.parse(await right.json())).toMatchObject({
      code: body.code,
      message: body.message,
    });
    const user = await stand.prisma.user.findUniqueOrThrow({ where: { id: account.id } });
    expect(user.totpLastStep).toBeNull();
    expect(await stand.prisma.session.count({ where: { userId: account.id } })).toBe(sessions);
  });

  it('leaves recovery codes, the open session and other accounts working', async () => {
    const account = await accountWithTwoFactor();
    const other = await accountWithTwoFactor();
    await fail(account, LIMIT);
    expect(
      (await attempt(await passwordTicket(account.email), wrongTotp(account.secret))).status,
    ).toBe(429);

    const recovered = await attempt(await passwordTicket(account.email), account.recoveryCodes[0]!);
    expect(recovered.status).toBe(200);

    // The open session keeps its own budget: it can still replace the recovery codes.
    await forgetUsedStep(account.id);
    const managed = await post(
      '/two-factor/recovery-codes',
      { password, code: totpAt(account.secret, currentStep()) },
      account.accessToken,
    );
    expect(managed.status).toBe(200);

    await forgetUsedStep(other.id);
    const unaffected = await attempt(
      await passwordTicket(other.email),
      totpAt(other.secret, currentStep()),
    );
    expect(unaffected.status).toBe(200);
  });

  it('gives a right code its attempt back and keeps the failures before it', async () => {
    const account = await accountWithTwoFactor();
    await fail(account, LIMIT - 1);
    for (let success = 0; success < 2; success += 1) {
      await forgetUsedStep(account.id);
      const accepted = await attempt(
        await passwordTicket(account.email),
        totpAt(account.secret, currentStep()),
      );
      expect(accepted.status).toBe(200);
    }
    await fail(account, 1);
    expect(
      (await attempt(await passwordTicket(account.email), wrongTotp(account.secret))).status,
    ).toBe(429);
  });

  it('lets only one of two parallel attempts take the last place', async () => {
    const account = await accountWithTwoFactor();
    await fail(account, LIMIT - 1);
    const ticket = await passwordTicket(account.email);
    await endShortWindow();
    const code = wrongTotp(account.secret);
    const answers = await Promise.all(
      [0, 1].map((instance) => post('/login/two-factor', { ticket, code }, undefined, instance)),
    );
    expect(answers.map(({ status }) => status).sort()).toEqual([401, 429]);
  });

  it('counts nothing for a ticket no first factor has issued', async () => {
    const account = await accountWithTwoFactor();
    const refused = await attempt('x'.repeat(43), wrongTotp(account.secret));
    expect(refused.status).toBe(401);
    expect(await stand.redis.keys('ratelimit:two-factor:login:*')).toEqual([]);
  });
});

describe('the report of a spent limit to the owner (UL-936)', () => {
  const limitLetters = (account: Account) =>
    mailbox.letters.filter(
      ({ to, idempotencyKey }) =>
        to === account.email &&
        idempotencyKey?.startsWith(`two-factor-sign-in-limit/${account.id}/`) === true,
    );
  const journal = (account: Account) =>
    stand.prisma.auditLog.findMany({
      where: { action: 'two_factor.sign_in', subjectUserId: account.id },
    });

  /** The row and the letter follow the answer: waits for `count` of each. */
  async function expectReports(account: Account, count: number): Promise<void> {
    await waitFor(async () => {
      expect(limitLetters(account)).toHaveLength(count);
      expect(await journal(account)).toHaveLength(count);
    });
  }

  /** Gives reports that must not come the time to come. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

  /** As many attempts at once as the short limit admits, on both instances in turn. */
  async function parallelRound(account: Account, ticket: string): Promise<number[]> {
    await endShortWindow();
    const code = wrongTotp(account.secret);
    const answers = await Promise.all(
      [0, 1, 0, 1, 0].map((instance) =>
        post('/login/two-factor', { ticket, code }, undefined, instance),
      ),
    );
    return answers.map(({ status }) => status);
  }

  it(
    'sends one letter and writes one row for 25 parallel wrong codes on two instances',
    async () => {
      const account = await accountWithTwoFactor();
      await stand.prisma.user.update({ where: { id: account.id }, data: { locale: 'ru' } });
      const ticket = await passwordTicket(account.email);
      const statuses: number[] = [];
      for (let round = 0; round < 5; round += 1) {
        statuses.push(...(await parallelRound(account, ticket)));
      }
      expect(statuses.filter((status) => status === 401)).toHaveLength(LIMIT);
      expect(statuses.filter((status) => status === 429)).toHaveLength(5);

      await expectReports(account, 1);
      // Later refusals, and a sign-in with a recovery code, report nothing more.
      await parallelRound(account, ticket);
      const recovered = await attempt(
        await passwordTicket(account.email),
        account.recoveryCodes[0]!,
      );
      expect(recovered.status).toBe(200);
      await settle();
      await expectReports(account, 1);

      const [letter] = limitLetters(account);
      expect(letter!.html).toContain('lang="ru"');
      expect(letter!.text).toContain('/settings/security');
      expect(letter!.text).not.toMatch(/\d{6}|127\.0\.0\.1|::1/);
      const [row] = await journal(account);
      expect(row).toMatchObject({
        actorKind: 'SYSTEM',
        actorUserId: null,
        targetType: 'user',
        targetId: account.id,
        meta: { outcome: 'throttled', system: 'two-factor-sign-in' },
      });
    },
    caseTimeout(2),
  );

  it(
    'reports again when the limit of the next window is spent',
    async () => {
      const account = await accountWithTwoFactor();
      await fail(account, LIMIT);
      const ticket = await passwordTicket(account.email);
      // The day ends in five seconds: the mark of the report has to end with it by itself.
      const limitKeys = await stand.redis.keys('ratelimit:two-factor:login:user:*');
      expect(limitKeys.length).toBeGreaterThan(0);
      for (const key of limitKeys) await stand.redis.pExpire(key, 5_000);
      expect((await attempt(ticket, wrongTotp(account.secret))).status).toBe(429);
      await expectReports(account, 1);
      await vi.waitFor(
        async () => {
          expect(await stand.redis.keys('ratelimit:two-factor:login:*')).toEqual([]);
        },
        { ...WAIT, timeout: 20_000 },
      );

      await fail(account, LIMIT);
      await settle();
      await expectReports(account, 1);
      expect((await attempt(ticket, wrongTotp(account.secret), 1)).status).toBe(429);
      await expectReports(account, 2);
    },
    caseTimeout(6),
  );

  it('refuses the same way while the mail is down, and keeps the count', async () => {
    const account = await accountWithTwoFactor();
    await fail(account, LIMIT);
    send.mockImplementation(() => Promise.reject(new Error('transport down')));
    const ticket = await passwordTicket(account.email);
    for (const instance of [0, 1]) {
      const limited = await attempt(ticket, wrongTotp(account.secret), instance);
      expect(limited.status).toBe(429);
      expect(TwoFactorRateLimitResponseSchema.parse(await limited.json()).code).toBe(
        'auth.too_many_two_factor_attempts',
      );
    }
    await waitFor(async () => {
      expect(await journal(account)).toHaveLength(1);
    });
  });
});
