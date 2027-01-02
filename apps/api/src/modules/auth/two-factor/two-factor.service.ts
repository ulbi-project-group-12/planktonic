import { SessionClient } from '../session/session-client.js';
import { randomUUIDv7 } from 'node:crypto';
import { HttpException, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DEFAULT_LOCALE,
  errorMessage,
  type Locale,
  type TwoFactorLoginRequest,
  type TwoFactorRateLimitResponse,
  type TwoFactorSetupConfirmResponse,
  type TwoFactorSetupStartResponse,
  type TwoFactorStatusResponse,
} from '@app/contracts';
import { verify } from 'argon2';
import { AuditService } from '../../../core/audit/audit.service.js';
import {
  appPublicUrl,
  twoFactorKeyRingFromEnv,
  type Env,
  type TwoFactorKeyRing,
} from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';
import { letterLocale } from '../../../core/mail/mail-locale.js';
import { MailService } from '../../../core/mail/mail.service.js';
import { twoFactorNoticeLetter } from '../../../core/mail/templates/two-factor-notice.js';
import { twoFactorSignInLimitLetter } from '../../../core/mail/templates/two-factor-sign-in-limit.js';
import type { TwoFactorNoticeEvent } from '../../../core/mail/messages/two-factor-notice.copy.js';
import { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import { settingsProductName } from '../../../core/settings/settings.product-name.js';
import { SettingsService } from '../../../core/settings/settings.service.js';
import { SessionSockets } from '../../../core/realtime/session-sockets.js';
import type { RateLimitBucket } from '../../../core/rate-limit/rate-limit.store.js';
import type { AuthenticatedUser } from '../auth.request.js';
import { safeNextPath } from '../email-link/next-path.js';
import { LoginAttemptsConnection } from '../login/login-attempts.connection.js';
import type { AttemptOutcome } from '../login/login-attempts.store.js';
import { type IssuedSession, SessionIssuer } from '../session/session-issuer.js';
import {
  LoginChallengeKind,
  prepareExternalLoginChallenge,
  preparePasswordLoginChallenge,
} from './login-challenge.js';
import { generateTotpSecret, matchTotpStep } from './totp.js';
import { pendingSetupExpired } from './two-factor-setup-policy.js';
import {
  backupCodeHash,
  backupCodeHashCandidates,
  decryptTotpSecret,
  encryptTotpSecret,
  generateBackupCodes,
} from './two-factor.secrets.js';
import { TwoFactorRepository, type TwoFactorUser } from './two-factor.repository.js';
import { VoiceRevocationService } from '../../voice/voice-revocation.service.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** The request facts an audit row keeps (ADR-0007 §6): never a body or a code. */
export interface TwoFactorRequestFacts {
  requestId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

/**
 * Authenticated factor checks are attacks on a six-digit code too, not only the public login's
 * second step. The daily ceiling keeps even patient distributed guessing negligible; the short
 * ceiling stops a burst long before the roughly one-million-code space becomes meaningful.
 */
const SETUP_ATTEMPT_LIMITS = [
  { limit: 5, windowMs: 15 * MINUTE_MS },
  { limit: 10, windowMs: DAY_MS },
] as const;
const MANAGE_ATTEMPT_LIMITS = [
  { limit: 5, windowMs: 15 * MINUTE_MS },
  { limit: 20, windowMs: DAY_MS },
] as const;

/**
 * Wrong authenticator codes at sign-in, per account and day (UL-924): the short limit of the
 * login attempts store starts over every 15 minutes, this one does not. Only a sign-in whose first
 * factor was right reaches it, whatever that factor was.
 *
 * An attempt is counted before its check and given back after it. If Redis fails or the process
 * stops in between, it stays counted until the window ends; that is accepted, since the other way
 * round a failure would open the limit.
 */
const SIGN_IN_FAILURE_LIMITS = [{ limit: 20, windowMs: DAY_MS }] as const;

/**
 * How much longer than the limit's window its "already reported" mark lives. Two refusals decided
 * just before the window ends may ask for the mark some time apart (each Redis call has 2 s), and
 * the later one must still find it. The next window cannot be spent this soon: the short limit of
 * the login attempts store alone makes twenty failures take minutes.
 */
const REPORT_MARK_MARGIN_MS = 5_000;

/** The facts of a refused sign-in: the journal keeps `ip` and `userAgent`, the letter neither. */
interface SignInRequestFacts {
  ip: string;
  userAgent: string | undefined;
  /** The language of the request, for an account that has none saved. */
  locale: Locale;
}

/** One spent window of SIGN_IN_FAILURE_LIMITS, as its first refusal saw it. */
interface SpentSignInLimit {
  userId: string;
  /** When the attempt was refused, before any later wait. */
  refusedAt: Date;
  windowEndsAt: number;
  request: SignInRequestFacts;
}

/** A time for a letter: UTC, to the minute. */
function letterTime(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** An authenticator code; every other value of TwoFactorCodeSchema is a recovery code. */
const AUTHENTICATOR_CODE = /^\d{6}$/u;

function attemptBuckets(
  scope: string,
  userId: string,
  limits: readonly { limit: number; windowMs: number }[],
): RateLimitBucket[] {
  return limits.map(({ limit, windowMs }) => ({
    scope: `${scope}:${String(windowMs)}`,
    subject: userId,
    limit,
    windowMs,
  }));
}

/**
 * A wrong password or code on an authenticated request is a 403, not a 401: the access token was
 * accepted, only the re-authentication failed. Clients refresh the token on 401 and retry, which
 * would send each wrong attempt twice and spend the attempt budget twice. The public sign-in step
 * (`completeLogin`) has no access token and keeps 401.
 */
const WRONG_FACTOR_STATUS = 403;

/** How fresh a session must be to stand in for the factors an account does not have (UL-530). */
export const RECENT_SIGN_IN_MS = 10 * MINUTE_MS;

/** The proof `verifyAccountOwner` asks of an account. */
export interface AccountOwnerProof {
  password: boolean;
  code: boolean;
  /** Neither factor exists: a sign-in within the last ten minutes is the proof. */
  recentSignIn: boolean;
}

function tooManyTwoFactorAttempts(retryAfterMs: number): HttpException {
  const body: TwoFactorRateLimitResponse = {
    statusCode: 429,
    code: 'auth.too_many_two_factor_attempts',
    message: errorMessage('auth.too_many_two_factor_attempts'),
    error: 'Too Many Requests',
    retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
  };
  return new HttpException(body, 429);
}

@Injectable()
export class TwoFactorService {
  private readonly logger = new Logger(TwoFactorService.name);

  constructor(
    private readonly repository: TwoFactorRepository,
    private readonly sessions: SessionIssuer,
    private readonly attempts: LoginAttemptsConnection,
    private readonly limiter: RateLimiter,
    private readonly config: ConfigService<Env, true>,
    private readonly mail: MailService,
    private readonly settings: SettingsService,
    // From the global RealtimeModule; absent only in auth tests that build AuthModule alone.
    @Optional() private readonly sockets?: SessionSockets,
    // From the global AuditModule; absent only in auth tests that build AuthModule alone.
    @Optional() private readonly audit?: AuditService,
    // From the global VoiceModule; absent only in auth tests that build AuthModule alone.
    @Optional() private readonly voice?: VoiceRevocationService,
  ) {}

  private async consumeAttemptBudget(
    scope: string,
    userId: string,
    limits: readonly { limit: number; windowMs: number }[],
  ): Promise<void> {
    const decision = await this.limiter.consume(attemptBuckets(scope, userId, limits));
    if (!decision.allowed) throw tooManyTwoFactorAttempts(decision.retryAfterMs);
  }

  /** The versioned 2FA keys; the env schema has checked their shape. */
  private keyRing(): TwoFactorKeyRing {
    const keyRing = twoFactorKeyRingFromEnv({
      TWO_FACTOR_ENCRYPTION_KEY: this.config.get('TWO_FACTOR_ENCRYPTION_KEY', { infer: true }),
      TWO_FACTOR_ENCRYPTION_KEYS: this.config.get('TWO_FACTOR_ENCRYPTION_KEYS', { infer: true }),
    });
    if (!keyRing) {
      throw apiError(503, 'service.unavailable', {
        message: 'Two-factor authentication is unavailable',
      });
    }
    return keyRing;
  }

  status(user: AuthenticatedUser): Promise<TwoFactorStatusResponse> {
    return this.repository.status(user.id);
  }

  /** 409 when this account cannot start setup: 2FA is already on, or it has no password. */
  async assertSetupAllowed(userId: string): Promise<TwoFactorUser> {
    const row = await this.requireUser(userId);
    if (!row.passwordHash.startsWith('$argon2id$')) {
      throw apiError(409, 'auth.two_factor_password_required');
    }
    if (row.totpEnabledAt) throw apiError(409, 'auth.two_factor_already_enabled');
    return row;
  }

  /**
   * Starts setup. The clear secret leaves the api only in this answer, for the QR/manual key. The
   * route needs a recent re-authentication of the session (UL-484), checked before this runs.
   */
  async startSetup(user: AuthenticatedUser): Promise<TwoFactorSetupStartResponse> {
    const keyRing = this.keyRing();
    const row = await this.assertSetupAllowed(user.id);

    const secret = generateTotpSecret();
    const saved = await this.repository.savePendingSecret(
      user.id,
      encryptTotpSecret(secret, keyRing),
    );
    if (!saved) throw apiError(409, 'auth.two_factor_already_enabled');
    const issuer = await settingsProductName(this.settings);
    const label = encodeURIComponent(`${issuer}:${row.email}`);
    const otpauthUrl =
      `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}` +
      '&algorithm=SHA1&digits=6&period=30';
    return { secret, otpauthUrl };
  }

  async confirmSetup(
    user: AuthenticatedUser,
    code: string,
    currentSessionId: string,
    acceptLanguage?: string,
    request: TwoFactorRequestFacts = {},
  ): Promise<TwoFactorSetupConfirmResponse> {
    const keyRing = this.keyRing();
    const row = await this.requireUser(user.id);
    if (row.totpEnabledAt) throw apiError(409, 'auth.two_factor_already_enabled');
    if (!row.totpSecretEncrypted) throw apiError(409, 'auth.two_factor_setup_not_started');
    if (pendingSetupExpired(row.totpPendingAt)) {
      // Clear exactly the draft this request read. If a confirmation that started before the
      // deadline is committing under the row lock right now, the conditional clear misses it and
      // the re-read reports the enabled state instead of misnaming it an expiry.
      const cleared = await this.repository.clearExpiredPendingSecret(user.id, row.totpGeneration);
      if (!cleared) {
        const current = await this.requireUser(user.id);
        if (current.totpEnabledAt) throw apiError(409, 'auth.two_factor_already_enabled');
      }
      throw apiError(409, 'auth.two_factor_setup_expired');
    }
    await this.consumeAttemptBudget('two-factor:setup:user', user.id, SETUP_ATTEMPT_LIMITS);

    const secret = decryptTotpSecret(row.totpSecretEncrypted, keyRing);
    const step = matchTotpStep(secret, code);
    if (step === null) throw apiError(WRONG_FACTOR_STATUS, 'auth.two_factor_invalid');

    const recoveryCodes = generateBackupCodes();
    const hashes = recoveryCodes.map((recoveryCode) =>
      backupCodeHash(user.id, recoveryCode, keyRing),
    );
    const enabled = await this.repository.enable(
      user.id,
      row.totpGeneration,
      step,
      hashes,
      currentSessionId,
      // Journaled in the enabling transaction (UL-484): no 2FA turns on without its audit row.
      async (tx, revoked) => {
        await this.requireAudit().record(tx, {
          actor: { kind: 'user', userId: user.id, sessionId: currentSessionId },
          action: 'two_factor.enable',
          target: { type: 'user', id: user.id },
          subjectUserId: user.id,
          before: { enabled: false },
          after: { enabled: true },
          meta: { revokedSessions: revoked.length },
          request,
        });
        await this.voice?.recordSessions(tx, user.id, revoked);
      },
    );
    if (enabled.status === 'expired') throw apiError(409, 'auth.two_factor_setup_expired');
    if (enabled.status === 'changed') {
      // The verified pending secret is gone: either another request enabled 2FA, or setup was
      // restarted or cleared (for instance by the first email-link sign-in) meanwhile.
      const current = await this.requireUser(user.id);
      throw apiError(
        409,
        current.totpEnabledAt
          ? 'auth.two_factor_already_enabled'
          : 'auth.two_factor_setup_not_started',
      );
    }
    for (const sessionId of enabled.revokedSessionIds) this.sockets?.disconnectSession(sessionId);
    this.notify('enabled', user.id, currentSessionId, acceptLanguage);
    return { recoveryCodes };
  }

  async disable(
    user: AuthenticatedUser,
    password: string,
    code: string,
    currentSessionId: string,
    acceptLanguage?: string,
  ): Promise<void> {
    const row = await this.requireEnabledUser(user.id);
    // Refused before any factor is spent; the repository checks again under the row lock.
    if (row.platformRole !== null) throw apiError(409, 'platform.two_factor_locked');
    await this.consumeAttemptBudget('two-factor:manage:user', user.id, MANAGE_ATTEMPT_LIMITS);
    await this.requirePassword(row, password);
    await this.requireSecondFactor(row, code);
    // Bound to the verified setting: if it was replaced meanwhile, the new one stays enabled.
    const result = await this.repository.disable(user.id, row.totpGeneration);
    if (result === 'platform_admin') throw apiError(409, 'platform.two_factor_locked');
    if (result === 'changed') throw apiError(409, 'auth.two_factor_not_enabled');
    this.notify('disabled', user.id, currentSessionId, acceptLanguage);
  }

  /**
   * Step-up (UL-544, the mechanism UL-484 can reuse): a fresh authenticator code or one recovery
   * code from a signed-in user, with its own attempt budget. True when the code is right; a used
   * TOTP step and a used recovery code are spent exactly as at sign-in, so neither replays. 409 when
   * 2FA is off, 429 once the budget is spent. The caller decides what a wrong code means.
   */
  async verifyStepUp(userId: string, code: string): Promise<boolean> {
    const row = await this.requireEnabledUser(userId);
    await this.consumeAttemptBudget('two-factor:step-up:user', userId, MANAGE_ATTEMPT_LIMITS);
    return this.verifySecondFactor(row, code);
  }

  async regenerateRecoveryCodes(
    user: AuthenticatedUser,
    password: string,
    code: string,
    currentSessionId: string,
    acceptLanguage?: string,
  ): Promise<TwoFactorSetupConfirmResponse> {
    const keyRing = this.keyRing();
    const row = await this.requireEnabledUser(user.id);
    await this.consumeAttemptBudget('two-factor:manage:user', user.id, MANAGE_ATTEMPT_LIMITS);
    await this.requirePassword(row, password);
    await this.requireSecondFactor(row, code);
    const recoveryCodes = generateBackupCodes();
    const replaced = await this.repository.replaceBackupCodes(
      user.id,
      row.totpGeneration,
      recoveryCodes.map((recoveryCode) => backupCodeHash(user.id, recoveryCode, keyRing)),
    );
    if (!replaced) throw apiError(409, 'auth.two_factor_not_enabled');
    this.notify('recovery-codes-reissued', user.id, currentSessionId, acceptLanguage);
    return { recoveryCodes };
  }

  /** What `verifyAccountOwner` will ask this account for, so clients show the right fields. */
  async accountOwnerProof(userId: string): Promise<AccountOwnerProof> {
    const row = await this.requireUser(userId);
    const password = row.passwordHash.startsWith('$argon2id$');
    const code = Boolean(row.totpEnabledAt && row.totpSecretEncrypted);
    return { password, code, recentSignIn: !password && !code };
  }

  /**
   * Re-authentication before a sensitive account change outside two-factor itself (UL-530 adds and
   * removes passkeys with it): the password when the account has one, and the authenticator or
   * recovery code when two-factor is on. An account with neither (GitHub, Google, Apple or
   * email-link only) proves itself by a recent sign-in instead: the calling session must be at
   * most RECENT_SIGN_IN_MS old, so a stolen access token or refresh token of an older session
   * cannot plant a credential. `scope` names the attempt budget.
   */
  async verifyAccountOwner(
    userId: string,
    sessionId: string,
    proof: { password?: string | undefined; code?: string | undefined },
    scope = 'two-factor:manage:user',
  ): Promise<void> {
    const row = await this.requireUser(userId);
    const hasPassword = row.passwordHash.startsWith('$argon2id$');
    const hasSecondFactor = Boolean(row.totpEnabledAt && row.totpSecretEncrypted);
    if (!hasPassword && !hasSecondFactor) {
      const startedAt = await this.repository.sessionStartedAt(userId, sessionId);
      if (!startedAt || Date.now() - startedAt.getTime() > RECENT_SIGN_IN_MS) {
        throw apiError(WRONG_FACTOR_STATUS, 'auth.recent_sign_in_required');
      }
      return;
    }
    await this.consumeAttemptBudget(scope, userId, MANAGE_ATTEMPT_LIMITS);
    if (hasPassword) {
      if (!proof.password) throw apiError(WRONG_FACTOR_STATUS, 'auth.invalid_credentials');
      await this.requirePassword(row, proof.password);
    }
    if (hasSecondFactor) {
      if (!proof.code) throw apiError(WRONG_FACTOR_STATUS, 'auth.two_factor_invalid');
      await this.requireSecondFactor(row, proof.code);
    }
  }

  /**
   * The "your second factor changed" letter (UL-485), after the answer and never in it: mail
   * latency must not hold the operation, and a lost letter is only noise — the change itself
   * has already committed. OWASP wants factor changes reported out-of-band, so the owner learns
   * of a hijack before losing access.
   */
  private notify(
    event: TwoFactorNoticeEvent,
    userId: string,
    sessionId: string,
    acceptLanguage: string | undefined,
  ): void {
    // The time of the change, taken before the reads below so the letter does not show their delay.
    const when = letterTime(new Date());
    void this.sendNotice(event, userId, sessionId, acceptLanguage, when).catch(() => {
      this.logger.warn(`Two-factor notice (${event}) of user=${userId} could not be sent`);
    });
  }

  private async sendNotice(
    event: TwoFactorNoticeEvent,
    userId: string,
    sessionId: string,
    acceptLanguage: string | undefined,
    when: string,
  ): Promise<void> {
    // Without a real transport there is nowhere to notify through; the change stands regardless.
    if (!this.mail.enabled) return;
    const [row, session] = await Promise.all([
      this.repository.findUser(userId),
      this.repository.findSessionDevice(sessionId),
    ]);
    if (!row) return;
    const deviceParts = [session?.browser, session?.os].filter((part) => part);
    const origin = appPublicUrl({
      APP_PUBLIC_URL: this.config.get('APP_PUBLIC_URL', { infer: true }),
    });
    // users_locale_check constrains the column, so the string the verifier read is a Locale.
    const rendered = twoFactorNoticeLetter(
      letterLocale(row.locale as Locale | null, acceptLanguage),
      {
        event,
        when,
        device: deviceParts.length > 0 ? deviceParts.join(', ') : null,
        securityUrl: `${origin}/settings/security`,
        logoUrl: `${origin}/brand/logo-light-640.png`,
        productName: await settingsProductName(this.settings),
      },
    );
    const kind = `two-factor-${event}`;
    await this.mail.send(kind, {
      to: row.email,
      ...rendered,
      // No natural entity id exists for these one-off operations; a fresh key per letter only
      // deduplicates the transport's own retries of this very send.
      idempotencyKey: `${kind}/${randomUUIDv7()}`,
    });
  }

  /**
   * Creates the half-authenticated ticket after a password login has verified the password; null
   * when that password was replaced since (a reset): the sign-in is then a failed one.
   */
  async createLoginChallenge(userId: string, passwordHash: string): Promise<string | null> {
    const { ticket, challenge } = preparePasswordLoginChallenge(userId, passwordHash);
    return (await this.repository.createLoginChallenge(challenge)) ? ticket : null;
  }

  /**
   * The half-authenticated ticket after an external provider (Google, Apple, GitHub) proved the
   * identity. Its completion issues the session only while the verified second factor is still
   * the enabled one, like the email-link challenge: there is no password to re-check. `nextPath`
   * is the return address the flow kept (GitHub's web redirect); the completion sanitizes it. An
   * account closed since the provider answered (UL-565) is told so: the identity is proven.
   */
  async createExternalLoginChallenge(
    userId: string,
    nextPath: string | null = null,
  ): Promise<string> {
    const { ticket, challenge } = prepareExternalLoginChallenge(userId);
    if (!(await this.repository.createLoginChallenge({ ...challenge, nextPath }))) {
      throw apiError(403, 'auth.account_blocked');
    }
    return ticket;
  }

  /**
   * Completes the shared second step. The ticket carries no authority by itself: it only names
   * the database row where the already verified first factor waits for this one session.
   */
  async completeLogin(
    { ticket, code }: TwoFactorLoginRequest,
    ip: string,
    userAgent?: string,
    locale: Locale = DEFAULT_LOCALE,
    client: SessionClient = SessionClient.WEB,
  ): Promise<IssuedSession & { next?: string }> {
    this.sessions.secrets();
    const challenge = await this.repository.findLoginChallenge(ticket);
    if (
      !challenge ||
      challenge.consumedAt ||
      challenge.expiresAt <= new Date() ||
      challenge.user.deactivatedAt
    ) {
      throw apiError(401, 'auth.two_factor_challenge_invalid');
    }

    const admission = await this.attempts.run((store) => store.begin(challenge.user.email, ip));
    if ('retryAfterMs' in admission) {
      throw new HttpException(
        {
          statusCode: 429,
          code: 'auth.too_many_login_attempts',
          message: 'Too many login attempts',
          retryAfterSeconds: Math.ceil(admission.retryAfterMs / 1000),
        },
        429,
      );
    }

    let outcome: AttemptOutcome = 'cancelled';
    try {
      const row = await this.requireEnabledUser(challenge.userId);
      const valid = await this.verifySignInFactor(row, code, { ip, userAgent, locale });
      if (!valid) {
        outcome = 'failure';
        throw apiError(401, 'auth.two_factor_invalid');
      }

      let session: IssuedSession | null;
      if (challenge.kind === LoginChallengeKind.PASSWORD) {
        const consumed = await this.repository.consumeLoginChallenge(challenge.id);
        if (!consumed) throw apiError(401, 'auth.two_factor_challenge_invalid');
        if (!challenge.passwordHash) throw apiError(401, 'auth.two_factor_challenge_invalid');
        session = await this.sessions.issueForPassword(
          challenge.userId,
          challenge.passwordHash,
          userAgent,
          locale,
          row.totpGeneration,
          client,
        );
      } else {
        // EMAIL_LINK and EXTERNAL (UL-526): no password to re-check, only the second factor. The
        // challenge is spent in the session's transaction, so a password reset that deleted it
        // meanwhile also stops this sign-in (UL-811).
        session = await this.sessions.issueForEmailLink(
          challenge.userId,
          challenge.id,
          userAgent,
          locale,
          row.totpGeneration,
          client,
        );
      }
      if (!session) throw apiError(401, 'auth.two_factor_challenge_invalid');
      outcome = 'success';
      // Return the destination only now, after every required factor: an invite address can be
      // a bearer secret and must not travel in the first factor's 401 challenge.
      const next = safeNextPath(challenge.nextPath ?? undefined);
      return next ? { ...session, next } : session;
    } finally {
      await this.attempts.run((store) =>
        store.finish(challenge.user.email, ip, admission.id, outcome),
      );
    }
  }

  /**
   * The second factor of a sign-in under its daily limit of failures. The attempt is counted
   * before the check, atomically, so parallel guesses on two replicas cannot slip past the limit;
   * anything but a wrong code gives it back. Once the limit is spent the code is not looked at,
   * so the refusal says nothing about it.
   *
   * Recovery codes neither count nor are refused: the owner keeps a way in when the limit is
   * spent. Forty random bits do not need a daily limit; the short one is enough for them.
   */
  private async verifySignInFactor(
    row: TwoFactorUser,
    code: string,
    request: SignInRequestFacts,
  ): Promise<boolean> {
    if (!AUTHENTICATOR_CODE.test(code)) return this.verifySecondFactor(row, code);
    const decision = await this.limiter.consumeAttempt(
      attemptBuckets('two-factor:login:user', row.id, SIGN_IN_FAILURE_LIMITS),
    );
    if (!decision.allowed) {
      await this.reportSpentSignInLimit(row.id, decision.retryAfterMs, request);
      throw tooManyTwoFactorAttempts(decision.retryAfterMs);
    }
    let wrong = false;
    try {
      const valid = await this.verifySecondFactor(row, code);
      wrong = !valid;
      return valid;
    } finally {
      if (!wrong) await this.limiter.release(decision.receipt);
    }
  }

  /**
   * One log line, one journal row and one letter to the owner per window (UL-936), not one per
   * refused attempt: the mark in Redis is taken once for all replicas and expires with the window.
   * Never throws, and waits only for the mark, which every refusal asks for: the refusal is already
   * decided, and neither its answer nor its time depends on the journal or the mail. When the mark's
   * answer is unknown nothing is sent, as the alternative is a letter per attempt.
   */
  private async reportSpentSignInLimit(
    userId: string,
    retryAfterMs: number,
    request: SignInRequestFacts,
  ): Promise<void> {
    const refusedAt = new Date();
    try {
      const mark = await this.limiter.consume([
        {
          scope: 'two-factor:login:limit-logged:user',
          subject: userId,
          limit: 1,
          windowMs: retryAfterMs + REPORT_MARK_MARGIN_MS,
        },
      ]);
      if (!mark.allowed) return;
    } catch {
      this.logger.warn(
        `Daily limit of sign-in codes reached, the log mark was not written user=${userId}`,
      );
      return;
    }
    this.logger.warn(`Daily limit of sign-in codes reached user=${userId}`);
    const spent: SpentSignInLimit = {
      userId,
      refusedAt,
      windowEndsAt: refusedAt.getTime() + retryAfterMs,
      request,
    };
    // Side by side, so a stuck journal does not hold the letter. Errors are logged without their
    // text, which may quote the address.
    void this.journalSpentSignInLimit(spent).catch(() => {
      this.logger.warn(`Spent limit of sign-in codes could not be journaled user=${userId}`);
    });
    void this.sendSpentSignInLimit(spent).catch(() => {
      this.logger.warn(`Letter about the spent limit could not be sent user=${userId}`);
    });
  }

  /** The actor is the system: nobody is signed in, and it may not have been the owner. */
  private async journalSpentSignInLimit({ userId, request }: SpentSignInLimit): Promise<void> {
    const audit = this.audit;
    if (!audit) throw new Error('The audit journal is not available');
    await this.repository.transaction((tx) =>
      audit.record(tx, {
        actor: { kind: 'system', name: 'two-factor-sign-in' },
        action: 'two_factor.sign_in',
        target: { type: 'user', id: userId },
        subjectUserId: userId,
        meta: { outcome: 'throttled' },
        request: { ip: request.ip, userAgent: request.userAgent },
      }),
    );
  }

  private async sendSpentSignInLimit({
    userId,
    refusedAt,
    windowEndsAt,
    request,
  }: SpentSignInLimit): Promise<void> {
    if (!this.mail.enabled) return;
    // Read now, not taken from the sign-in: the account may have been closed since.
    const row = await this.repository.findUser(userId);
    if (!row || row.deactivatedAt) return;
    const origin = appPublicUrl({
      APP_PUBLIC_URL: this.config.get('APP_PUBLIC_URL', { infer: true }),
    });
    // users_locale_check constrains the column, so the string is a Locale.
    const rendered = twoFactorSignInLimitLetter((row.locale as Locale | null) ?? request.locale, {
      when: letterTime(refusedAt),
      securityUrl: `${origin}/settings/security`,
      logoUrl: `${origin}/brand/logo-light-640.png`,
      productName: await settingsProductName(this.settings),
    });
    const kind = 'two-factor-sign-in-limit';
    const sent = await this.mail.send(kind, {
      to: row.email,
      ...rendered,
      // The window names the letter, so a repeated send of it is the same letter.
      idempotencyKey: `${kind}/${userId}/${String(Math.round(windowEndsAt / MINUTE_MS))}`,
    });
    // MailService.send never rejects, and its own log line does not say whose letter it was.
    if (!sent) throw new Error('The letter was not accepted');
  }

  private requireAudit(): AuditService {
    // Fail closed: 2FA does not turn on unjournaled.
    if (!this.audit) throw apiError(503, 'service.unavailable');
    return this.audit;
  }

  private async requireUser(userId: string): Promise<TwoFactorUser> {
    const row = await this.repository.findUser(userId);
    if (!row || row.deactivatedAt) throw apiError(401, 'auth.unauthorized');
    return row;
  }

  private async requireEnabledUser(
    userId: string,
  ): Promise<TwoFactorUser & { totpSecretEncrypted: string }> {
    const row = await this.requireUser(userId);
    if (!row.totpEnabledAt || !row.totpSecretEncrypted) {
      throw apiError(409, 'auth.two_factor_not_enabled');
    }
    return { ...row, totpSecretEncrypted: row.totpSecretEncrypted };
  }

  private async requirePassword(row: TwoFactorUser, password: string): Promise<void> {
    if (!row.passwordHash.startsWith('$argon2id$') || !(await verify(row.passwordHash, password))) {
      throw apiError(WRONG_FACTOR_STATUS, 'auth.invalid_credentials');
    }
  }

  private async requireSecondFactor(row: TwoFactorUser, code: string): Promise<void> {
    if (!(await this.verifySecondFactor(row, code))) {
      throw apiError(WRONG_FACTOR_STATUS, 'auth.two_factor_invalid');
    }
  }

  private async verifySecondFactor(row: TwoFactorUser, code: string): Promise<boolean> {
    const keyRing = this.keyRing();
    if (AUTHENTICATOR_CODE.test(code)) {
      if (!row.totpSecretEncrypted) return false;
      const step = matchTotpStep(decryptTotpSecret(row.totpSecretEncrypted, keyRing), code);
      return step !== null && this.repository.acceptTotpStep(row.id, step);
    }
    return this.repository.consumeBackupCode(
      row.id,
      backupCodeHashCandidates(row.id, code, keyRing),
    );
  }
}
