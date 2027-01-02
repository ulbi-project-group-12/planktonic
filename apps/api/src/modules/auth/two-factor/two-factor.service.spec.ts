import { randomBytes, randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import { TwoFactorRateLimitResponseSchema } from '@app/contracts';
import { HttpException, Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import type { AuditService } from '../../../core/audit/audit.service.js';
import { type Env, parseTwoFactorKeyRing } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';
import type { MailService } from '../../../core/mail/mail.service.js';
import type {
  AttemptDecision,
  RateLimitBucket,
} from '../../../core/rate-limit/rate-limit.store.js';
import type { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import type { SettingsService } from '../../../core/settings/settings.service.js';
import type { LoginAttemptsConnection } from '../login/login-attempts.connection.js';
import type { VoiceRevocationService } from '../../voice/voice-revocation.service.js';
import type { SessionIssuer } from '../session/session-issuer.js';
import { LoginChallengeKind } from './login-challenge.js';
import { generateTotpSecret, totpAt } from './totp.js';
import type { TwoFactorRepository } from './two-factor.repository.js';
import { backupCodeHash, encryptTotpSecret } from './two-factor.secrets.js';
import { TwoFactorService } from './two-factor.service.js';

const DAY_SECONDS = 24 * 60 * 60;
const LIMIT = 20;
const KEYS = `v1:${randomBytes(32).toString('base64')}`;
const RECOVERY_CODE = 'ABCD-EFGH';
const WRONG_RECOVERY_CODE = 'ZZZZ-ZZZZ';

const userId = randomUUID();
/** The transaction the repository opens; only the journal may be given it. */
const TX = {};
const secret = generateTotpSecret();
const recoveryHash = backupCodeHash(userId, RECOVERY_CODE, parseTwoFactorKeyRing(KEYS)!);
const step = () => Math.floor(Date.now() / 1000 / 30);

function wrongCode(): string {
  const valid = new Set([-2, -1, 0, 1, 2].map((offset) => totpAt(secret, step() + offset)));
  return ['000000', '111111', '222222', '333333', '444444', '555555'].find((c) => !valid.has(c))!;
}

/** The counting rules of RateLimitStore, in memory; the real scripts run in the integration spec. */
function memoryLimiter() {
  const windows = new Map<string, { count: number; generation: string }>();
  const take = (buckets: readonly RateLimitBucket[]): AttemptDecision => {
    const keys = buckets.map(({ scope, subject }) => `${scope}:${subject}`);
    const full = buckets.filter(({ limit }, i) => (windows.get(keys[i]!)?.count ?? 0) >= limit);
    if (full.length > 0) {
      return { allowed: false, retryAfterMs: Math.max(...full.map(({ windowMs }) => windowMs)) };
    }
    const generations = keys.map((key) => {
      const window = windows.get(key) ?? { count: 0, generation: randomUUID() };
      windows.set(key, { ...window, count: window.count + 1 });
      return window.generation;
    });
    return { allowed: true, receipt: { keys, generations } };
  };
  return {
    consume: vi.fn<RateLimiter['consume']>((buckets) => Promise.resolve(take(buckets))),
    consumeAttempt: vi.fn<RateLimiter['consumeAttempt']>((buckets) =>
      Promise.resolve(take(buckets)),
    ),
    release: vi.fn<RateLimiter['release']>(({ keys, generations }) => {
      keys.forEach((key, i) => {
        const window = windows.get(key);
        if (!window || window.generation !== generations[i]) return;
        windows.set(key, { ...window, count: window.count - 1 });
      });
      return Promise.resolve();
    }),
    /** Ends every window: the next attempt opens a new one. */
    endWindows: () => {
      windows.clear();
    },
  };
}

function setup() {
  const limiter = memoryLimiter();
  // The short sign-in limit always admits here: each attempt comes after its window has passed.
  const store = {
    begin: vi.fn().mockResolvedValue({ id: 'reservation' }),
    finish: vi.fn().mockResolvedValue(undefined),
  };
  const repository = {
    createLoginChallenge: vi.fn().mockResolvedValue(true),
    transaction: vi.fn((work: (tx: unknown) => Promise<unknown>) => work(TX)),
    findLoginChallenge: vi.fn().mockResolvedValue({
      id: randomUUID(),
      userId,
      kind: LoginChallengeKind.EXTERNAL,
      passwordHash: null,
      nextPath: null,
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
      user: { email: 'ada@example.com', deactivatedAt: null },
    }),
    findUser: vi.fn().mockResolvedValue({
      id: userId,
      email: 'ada@example.com',
      locale: null,
      passwordHash: '!',
      deactivatedAt: null,
      totpEnabledAt: new Date(),
      totpGeneration: 1,
      totpSecretEncrypted: encryptTotpSecret(secret, parseTwoFactorKeyRing(KEYS)!),
    }),
    acceptTotpStep: vi.fn().mockResolvedValue(true),
    consumeBackupCode: vi.fn((_: string, hashes: string[]) =>
      Promise.resolve(hashes.includes(recoveryHash)),
    ),
  };
  const sessions = {
    secrets: vi.fn(),
    issueForEmailLink: vi.fn().mockResolvedValue({ accessToken: 'a', refreshToken: 'r' }),
  };
  const mail = {
    enabled: false,
    send: vi.fn<MailService['send']>().mockResolvedValue(true),
  };
  const audit = vi.fn().mockResolvedValue({ id: 'audit' });
  const recordSessions = vi.fn().mockResolvedValue(undefined);
  const service = new TwoFactorService(
    repository as unknown as TwoFactorRepository,
    sessions as unknown as SessionIssuer,
    {
      run: (operation: (s: typeof store) => Promise<unknown>) => operation(store),
    } as unknown as LoginAttemptsConnection,
    limiter as unknown as RateLimiter,
    {
      get: (key: string) => (key === 'TWO_FACTOR_ENCRYPTION_KEYS' ? KEYS : undefined),
    } as unknown as ConfigService<Env, true>,
    mail as unknown as MailService,
    { describe: () => ({ value: 'Acme', source: 'env' }) } as unknown as SettingsService,
    undefined,
    { record: audit } as unknown as AuditService,
    { recordSessions } as unknown as VoiceRevocationService,
  );
  return {
    service,
    audit,
    mail,
    recordSessions,
    limiter,
    store,
    repository,
    sessions,
    signIn: (code: string, locale?: 'en' | 'ru') =>
      service.completeLogin({ ticket: 't'.repeat(43), code }, '127.0.0.1', 'Browser/1', locale),
  };
}

async function refusal(promise: Promise<unknown>): Promise<{ status: number; body: unknown }> {
  const error: unknown = await promise.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  if (!(error instanceof HttpException)) throw new Error('Expected an HttpException');
  return { status: error.getStatus(), body: error.getResponse() };
}

describe('the daily limit of failed second factors at sign-in (UL-924)', () => {
  let h: ReturnType<typeof setup>;
  beforeEach(() => {
    h = setup();
  });

  async function spendLimit() {
    for (let failure = 0; failure < LIMIT; failure += 1) {
      expect((await refusal(h.signIn(wrongCode()))).status).toBe(401);
    }
  }

  it('refuses attempt 21 of the day although the short limit admits it', async () => {
    await spendLimit();

    const { status, body } = await refusal(h.signIn(wrongCode()));
    expect(status).toBe(429);
    expect(TwoFactorRateLimitResponseSchema.parse(body)).toMatchObject({
      code: 'auth.too_many_two_factor_attempts',
      retryAfterSeconds: DAY_SECONDS,
    });
    // The refused attempt leaves the short limit as it was.
    expect(h.store.finish).toHaveBeenLastCalledWith(
      'ada@example.com',
      '127.0.0.1',
      'reservation',
      'cancelled',
    );
  });

  it('answers a right and a wrong code alike once the limit is spent, and checks neither', async () => {
    await spendLimit();
    h.repository.acceptTotpStep.mockClear();

    const wrong = await refusal(h.signIn(wrongCode()));
    const right = await refusal(h.signIn(totpAt(secret, step())));
    expect(right).toEqual(wrong);
    expect(h.repository.acceptTotpStep).not.toHaveBeenCalled();
    expect(h.sessions.issueForEmailLink).not.toHaveBeenCalled();
  });

  it('logs the spent limit once per account and window, not once per refused attempt', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      await spendLimit();
      for (let refused = 0; refused < 3; refused += 1) {
        expect((await refusal(h.signIn(wrongCode()))).status).toBe(429);
      }
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `Daily limit of sign-in codes reached user=${userId}`,
      );
      // The mark ends just after the window of the limit itself, so the next window logs again,
      // and a refusal decided at the very end of this one still finds the mark.
      expect(h.limiter.consume).toHaveBeenLastCalledWith([
        expect.objectContaining({
          subject: userId,
          limit: 1,
          windowMs: DAY_SECONDS * 1000 + 5_000,
        }),
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the refusal, and its wait, when the mark of the log line cannot be written', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      await spendLimit();
      h.limiter.consume.mockRejectedValue(apiError(503, 'service.unavailable'));
      expect(await refusal(h.signIn(wrongCode()))).toMatchObject({
        status: 429,
        body: { code: 'auth.too_many_two_factor_attempts', retryAfterSeconds: DAY_SECONDS },
      });
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `Daily limit of sign-in codes reached, the log mark was not written user=${userId}`,
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('gives a right code back only to the window it was counted in', async () => {
    let accept: (accepted: boolean) => void = () => undefined;
    h.repository.acceptTotpStep.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        accept = resolve;
      }),
    );
    const slow = h.signIn(totpAt(secret, step()));
    await vi.waitFor(() => {
      expect(h.repository.acceptTotpStep).toHaveBeenCalledOnce();
    });
    h.limiter.endWindows();
    await spendLimit();

    accept(true);
    await expect(slow).resolves.toMatchObject({ accessToken: 'a' });
    expect(h.limiter.release).toHaveBeenCalledOnce();
    expect((await refusal(h.signIn(wrongCode()))).status).toBe(429);
  });

  it('does not count right codes, and a right code does not clear the failures before it', async () => {
    for (let failure = 0; failure < LIMIT - 1; failure += 1) {
      await refusal(h.signIn(wrongCode()));
    }
    for (let success = 0; success < 3; success += 1) {
      await expect(h.signIn(totpAt(secret, step()))).resolves.toMatchObject({ accessToken: 'a' });
    }
    expect((await refusal(h.signIn(wrongCode()))).status).toBe(401);
    expect((await refusal(h.signIn(wrongCode()))).status).toBe(429);
  });

  it('counts the attempt before it checks the code', async () => {
    await h.signIn(totpAt(secret, step()));
    expect(h.limiter.consumeAttempt.mock.invocationCallOrder[0]).toBeLessThan(
      h.repository.acceptTotpStep.mock.invocationCallOrder[0]!,
    );
  });

  it('counts a right code that was already used as a failure', async () => {
    h.repository.acceptTotpStep.mockResolvedValue(false);
    expect((await refusal(h.signIn(totpAt(secret, step())))).status).toBe(401);
    expect(h.limiter.release).not.toHaveBeenCalled();
  });

  it('gives the attempt back when the check itself broke', async () => {
    h.repository.acceptTotpStep.mockRejectedValue(new Error('database is down'));
    await expect(h.signIn(totpAt(secret, step()))).rejects.toThrow('database is down');
    expect(h.limiter.release).toHaveBeenCalledOnce();
  });

  it('keeps recovery codes working once the limit is spent', async () => {
    await spendLimit();
    await expect(h.signIn(RECOVERY_CODE)).resolves.toMatchObject({ accessToken: 'a' });
  });

  it('does not count wrong recovery codes, which only the short limit slows down', async () => {
    for (let failure = 0; failure < LIMIT + 1; failure += 1) {
      expect((await refusal(h.signIn(WRONG_RECOVERY_CODE))).status).toBe(401);
    }
    expect(h.limiter.consumeAttempt).not.toHaveBeenCalled();
    expect(h.store.finish).toHaveBeenLastCalledWith(
      'ada@example.com',
      '127.0.0.1',
      'reservation',
      'failure',
    );
  });

  it('counts nothing without a live ticket of a passed first factor', async () => {
    h.repository.findLoginChallenge.mockResolvedValue(null);
    expect((await refusal(h.signIn(wrongCode()))).status).toBe(401);
    expect(h.limiter.consumeAttempt).not.toHaveBeenCalled();
  });

  it('counts nothing when the short limit refuses first', async () => {
    h.store.begin.mockResolvedValue({ retryAfterMs: 1_000 });
    expect(await refusal(h.signIn(wrongCode()))).toMatchObject({
      status: 429,
      body: { code: 'auth.too_many_login_attempts' },
    });
    expect(h.limiter.consumeAttempt).not.toHaveBeenCalled();
  });

  it('answers 503 and checks no code while the limiter is unavailable', async () => {
    h.limiter.consumeAttempt.mockRejectedValue(apiError(503, 'service.unavailable'));
    expect((await refusal(h.signIn(totpAt(secret, step())))).status).toBe(503);
    expect(h.repository.acceptTotpStep).not.toHaveBeenCalled();
  });

  it('leaves the checks of an open session their own budget', async () => {
    await spendLimit();
    await expect(h.service.verifyStepUp(userId, totpAt(secret, step()))).resolves.toBe(true);
  });
});

describe('the report of a spent daily limit to the owner (UL-936)', () => {
  const NOW = new Date('2027-01-02T10:20:59.900Z');
  let h: ReturnType<typeof setup>;
  let warn: MockInstance<Logger['warn']>;
  beforeEach(async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    h = setup();
    h.mail.enabled = true;
    await spend();
  });
  afterEach(() => {
    // No log line of any case may name the address or a code.
    for (const [line] of warn.mock.calls) {
      expect(String(line)).not.toMatch(/@|(?<![\w-])\d{6}(?![\w-])/);
    }
    warn.mockRestore();
    vi.useRealTimers();
  });

  async function spend() {
    for (let failure = 0; failure < LIMIT; failure += 1) await refusal(h.signIn(wrongCode()));
  }

  /** One refused attempt, and whatever it started without waiting for it. */
  async function refuse(locale?: 'en' | 'ru') {
    const refused = await refusal(h.signIn(wrongCode(), locale));
    await new Promise((resolve) => setImmediate(resolve));
    return refused;
  }

  const LIMITED = {
    status: 429,
    body: { code: 'auth.too_many_two_factor_attempts', retryAfterSeconds: DAY_SECONDS },
  };
  const letter = () => h.mail.send.mock.calls[0]![1];

  it('writes one journal row and sends one letter, at the first refusal only', async () => {
    expect(h.audit).not.toHaveBeenCalled();
    expect(h.mail.send).not.toHaveBeenCalled();

    for (let refused = 0; refused < 3; refused += 1) {
      expect(await refuse()).toMatchObject(LIMITED);
    }

    expect(h.audit).toHaveBeenCalledExactlyOnceWith(TX, {
      actor: { kind: 'system', name: 'two-factor-sign-in' },
      action: 'two_factor.sign_in',
      target: { type: 'user', id: userId },
      subjectUserId: userId,
      meta: { outcome: 'throttled' },
      request: { ip: '127.0.0.1', userAgent: 'Browser/1' },
    });
    const windowEnd = Math.round((NOW.getTime() + DAY_SECONDS * 1000) / 60_000);
    expect(h.mail.send).toHaveBeenCalledExactlyOnceWith(
      'two-factor-sign-in-limit',
      expect.objectContaining({
        to: 'ada@example.com',
        idempotencyKey: `two-factor-sign-in-limit/${userId}/${String(windowEnd)}`,
      }),
    );
    expect(letter().text).toContain('/settings/security');
    for (const body of [letter().text, letter().html]) {
      expect(body).not.toContain('127.0.0.1');
      expect(body).not.toContain('Browser/1');
    }
  });

  it('reports the next spent window again, under another key', async () => {
    await refuse();
    h.limiter.endWindows();
    const nextDay = NOW.getTime() + DAY_SECONDS * 1000;
    vi.setSystemTime(nextDay);
    const ticket = (await h.repository.findLoginChallenge()) as object;
    h.repository.findLoginChallenge.mockResolvedValue({
      ...ticket,
      expiresAt: new Date(nextDay + 60_000),
    });
    await spend();
    expect(h.mail.send).toHaveBeenCalledOnce();
    await refuse();

    expect(h.audit).toHaveBeenCalledTimes(2);
    expect(h.mail.send).toHaveBeenCalledTimes(2);
    const keys = h.mail.send.mock.calls.map(([, message]) => message.idempotencyKey);
    expect(new Set(keys).size).toBe(2);
  });

  it('names the time of the attempt, not of the reads after it', async () => {
    h.limiter.consume.mockImplementationOnce(() => {
      vi.setSystemTime(NOW.getTime() + 120_000);
      return Promise.resolve({ allowed: true });
    });
    await refuse();
    expect(letter().text).toContain('2027-01-02 10:20 UTC');
  });

  it('sends nothing when it is not known whether the window was reported', async () => {
    h.limiter.consume.mockRejectedValue(apiError(503, 'service.unavailable'));
    expect(await refuse()).toMatchObject(LIMITED);
    expect(h.audit).not.toHaveBeenCalled();
    expect(h.mail.send).not.toHaveBeenCalled();
  });

  it('answers the same when the mail fails, and keeps the count', async () => {
    // What MailService answers for any error of its transport; it never rejects.
    h.mail.send.mockResolvedValue(false);
    expect(await refuse()).toMatchObject(LIMITED);
    expect(h.audit).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      `Letter about the spent limit could not be sent user=${userId}`,
    );
    expect(await refuse()).toMatchObject(LIMITED);
    expect(h.mail.send).toHaveBeenCalledOnce();
  });

  it('answers the same when the account cannot be read for the letter', async () => {
    const row = (await h.repository.findUser()) as object;
    // The sign-in itself reads the account before the database fails.
    h.repository.findUser
      .mockResolvedValueOnce(row)
      .mockRejectedValue(new Error('ada@example.com'));
    expect(await refuse()).toMatchObject(LIMITED);
    expect(h.mail.send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      `Letter about the spent limit could not be sent user=${userId}`,
    );
  });

  it('answers the same and still writes the letter when the journal fails', async () => {
    h.audit.mockRejectedValue(new Error('ada@example.com'));
    expect(await refuse()).toMatchObject(LIMITED);
    expect(h.mail.send).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      `Spent limit of sign-in codes could not be journaled user=${userId}`,
    );
  });

  it('answers the same without a journal', async () => {
    Object.assign(h.service, { audit: undefined });
    expect(await refuse()).toMatchObject(LIMITED);
    expect(h.mail.send).toHaveBeenCalledOnce();
  });

  it('waits for neither the journal nor the mail', async () => {
    const never = new Promise<never>(() => undefined);
    h.audit.mockReturnValue(never);
    h.mail.send.mockReturnValue(never);
    expect(await refuse()).toMatchObject(LIMITED);
    expect(h.audit).toHaveBeenCalledOnce();
    expect(h.mail.send).toHaveBeenCalledOnce();
  });

  it('writes only the journal row while mail is disabled', async () => {
    h.mail.enabled = false;
    expect(await refuse()).toMatchObject(LIMITED);
    expect(h.audit).toHaveBeenCalledOnce();
    expect(h.mail.send).not.toHaveBeenCalled();
  });

  it.each([
    ['the language of the account', 'ru', 'en', 'lang="ru"'],
    ['the language of the request when the account has none', null, 'ru', 'lang="ru"'],
    ['English when neither is known', null, undefined, 'lang="en"'],
  ] as const)('writes the letter in %s', async (_, saved, requested, lang) => {
    const row = (await h.repository.findUser()) as object;
    h.repository.findUser.mockResolvedValue({ ...row, locale: saved });
    await refuse(requested);
    expect(letter().html).toContain(lang);
  });

  it.each([
    ['closed', { deactivatedAt: new Date() }],
    ['deleted', null],
  ])('sends no letter when the account was %s meanwhile', async (_, change) => {
    const row = (await h.repository.findUser()) as object;
    // The sign-in itself still reads the account as it was.
    h.repository.findUser
      .mockResolvedValueOnce(row)
      .mockResolvedValue(change && { ...row, ...change });
    expect(await refuse()).toMatchObject(LIMITED);
    expect(h.audit).toHaveBeenCalledOnce();
    // Nobody to write to is not a failure: only the line about the limit is logged.
    expect(warn).toHaveBeenCalledOnce();
    expect(h.mail.send).not.toHaveBeenCalled();
  });

  it('reports nothing for a recovery code while the limit is spent', async () => {
    await expect(h.signIn(RECOVERY_CODE)).resolves.toMatchObject({ accessToken: 'a' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.audit).not.toHaveBeenCalled();
    expect(h.mail.send).not.toHaveBeenCalled();
  });
});

describe('the challenge after an external provider (UL-565)', () => {
  it('gives a ticket, or says that the account was closed meanwhile', async () => {
    const h = setup();
    await expect(h.service.createExternalLoginChallenge(userId)).resolves.toMatch(/^[\w-]{43}$/);
    h.repository.createLoginChallenge.mockResolvedValue(false);
    expect(await refusal(h.service.createExternalLoginChallenge(userId))).toMatchObject({
      status: 403,
      body: { code: 'auth.account_blocked' },
    });
  });
});

it('ends the calls of the sessions that turning two-factor on ends (UL-1098)', async () => {
  const h = setup();
  const tx = {} as never;
  h.repository.findUser.mockResolvedValue({
    id: userId,
    totpEnabledAt: null,
    totpPendingAt: new Date(),
    totpGeneration: 1,
    totpSecretEncrypted: encryptTotpSecret(secret, parseTwoFactorKeyRing(KEYS)!),
  });
  const enable = vi.fn<TwoFactorRepository['enable']>(async (_u, _g, _s, _h, _keep, record) => {
    await record!(tx, ['ended']);
    return { status: 'enabled', revokedSessionIds: ['ended'] };
  });
  Object.assign(h.repository, { enable });

  await h.service.confirmSetup({ id: userId } as never, totpAt(secret, step()), 'kept');

  expect(h.recordSessions).toHaveBeenCalledExactlyOnceWith(tx, userId, ['ended']);
  // The voice states are the last locks of the transaction.
  expect(h.audit.mock.invocationCallOrder[0]!).toBeLessThan(
    h.recordSessions.mock.invocationCallOrder[0]!,
  );
});
