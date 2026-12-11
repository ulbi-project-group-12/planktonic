import { HttpException, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  errorMessage,
  type Locale,
  REAUTH_CODE_TTL_MINUTES,
  REAUTH_WINDOW_MINUTES,
  type ReauthCodeResponse,
  type ReauthMethod,
  type ReauthRateLimitResponse,
  type ReauthRequest,
  type ReauthResponse,
  type ReauthStatusResponse,
} from '@app/contracts';
import { verify } from 'argon2';
import type { Prisma } from '../../../generated/prisma/client.js';
import { AuditService } from '../../../core/audit/audit.service.js';
import { appPublicUrl, type Env } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';
import { letterLocale } from '../../../core/mail/mail-locale.js';
import { MailService } from '../../../core/mail/mail.service.js';
import { reauthCodeLetter } from '../../../core/mail/templates/reauth-code.js';
import type { RateLimitBucket } from '../../../core/rate-limit/rate-limit.store.js';
import { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import { settingsProductName } from '../../../core/settings/settings.product-name.js';
import { SettingsService } from '../../../core/settings/settings.service.js';
import { SessionIssuer } from '../session/session-issuer.js';
import { type ReauthAccount, ReauthRepository } from './reauth.repository.js';
import { digestsEqual, generateReauthCode, hashReauthCode } from './reauth.secrets.js';

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const DAY_MS = 24 * 60 * MINUTE_MS;

export const REAUTH_WINDOW_MS = REAUTH_WINDOW_MINUTES * MINUTE_MS;
const CODE_TTL_MS = REAUTH_CODE_TTL_MINUTES * MINUTE_MS;
const RESEND_AFTER_MS = MINUTE_MS;

/** 5 failed proofs per 15 minutes per user (UL-484 decision): password guesses and code guesses alike. */
const FAILURE_LIMITS = [{ scope: 'reauth:failure:user', limit: 5, windowMs: 15 * MINUTE_MS }];
/** At most one `throttled` journal row per failure window. */
const THROTTLED_AUDIT_LIMITS = [
  { scope: 'reauth:throttled-audit:user', limit: 1, windowMs: 15 * MINUTE_MS },
];
/** One letter a minute, and a daily ceiling so the route cannot be used to flood a mailbox. */
const SEND_LIMITS = [
  { scope: 'reauth:code:user:minute', limit: 1, windowMs: RESEND_AFTER_MS },
  { scope: 'reauth:code:user:day', limit: 10, windowMs: DAY_MS },
];

function buckets(
  limits: readonly { scope: string; limit: number; windowMs: number }[],
  userId: string,
): RateLimitBucket[] {
  return limits.map((limit) => ({ ...limit, subject: userId }));
}

function tooMany(code: ReauthRateLimitResponse['code'], retryAfterMs: number): HttpException {
  const body: ReauthRateLimitResponse = {
    statusCode: 429,
    code,
    message: errorMessage(code),
    error: 'Too Many Requests',
    retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / SECOND_MS)),
  };
  return new HttpException(body, 429);
}

/** The request facts an audit row keeps (ADR-0007 §6): never a body, a password or a code. */
export interface ReauthRequestFacts {
  requestId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

export interface ReauthCaller {
  userId: string;
  sessionId: string;
  request: ReauthRequestFacts;
}

/** An account with a real password proves itself with it; the rest (`!`, UNUSABLE_PASSWORD_HASH) by mail. */
export function reauthMethodOf(account: Pick<ReauthAccount, 'passwordHash'>): ReauthMethod {
  return account.passwordHash.startsWith('$argon2id$') ? 'password' : 'email_code';
}

/**
 * What became of a proof: `throttled` was refused by the failure limit before any check,
 * `session_gone` was right but the session ended meanwhile, so no window opened.
 */
type ReauthOutcome = 'success' | 'failure' | 'throttled' | 'session_gone';

const DB_METHOD = { password: 'PASSWORD', email_code: 'EMAIL_CODE' } as const;

/**
 * Re-authentication of the current session (UL-484, decision in the ticket's comment #105): a
 * fresh proof of the owner opens a 10-minute window on the server-side session row, and routes
 * marked `@RequireRecentAuth()` need it. The window never slides. Every proof, right or wrong, is
 * written to the audit journal as `auth.reauth`.
 */
@Injectable()
export class ReauthService {
  private readonly logger = new Logger(ReauthService.name);

  constructor(
    private readonly repository: ReauthRepository,
    private readonly limiter: RateLimiter,
    private readonly sessions: SessionIssuer,
    private readonly mail: MailService,
    private readonly settings: SettingsService,
    private readonly config: ConfigService<Env, true>,
    // Global AuditModule; absent only in auth tests that build AuthModule alone and never re-auth.
    @Optional() private readonly audit?: AuditService,
  ) {}

  async status(userId: string, sessionId: string): Promise<ReauthStatusResponse> {
    const account = await this.requireAccount(userId);
    const at = await this.repository.findReauthenticatedAt(userId, sessionId);
    if (at === undefined) throw apiError(401, 'auth.unauthorized');
    const expiresAt = at ? new Date(at.getTime() + REAUTH_WINDOW_MS) : null;
    return {
      method: reauthMethodOf(account),
      expiresAt: expiresAt && expiresAt.getTime() > Date.now() ? expiresAt.toISOString() : null,
    };
  }

  /** The guard's check: 403 `auth.reauth_required` unless this session re-authenticated within the window. */
  async requireRecent(userId: string, sessionId: string): Promise<void> {
    const at = await this.repository.findReauthenticatedAt(userId, sessionId);
    if (at === undefined) throw apiError(401, 'auth.unauthorized');
    if (!at || at.getTime() + REAUTH_WINDOW_MS <= Date.now()) {
      throw apiError(403, 'auth.reauth_required');
    }
  }

  /** Mails a fresh code to the profile address of a passwordless account; it replaces the last one. */
  async sendCode(caller: ReauthCaller, acceptLanguage?: string): Promise<ReauthCodeResponse> {
    const { userId, sessionId } = caller;
    const account = await this.requireAccount(userId);
    if (reauthMethodOf(account) !== 'email_code') {
      throw apiError(409, 'auth.reauth_method_unavailable');
    }
    // No transport, no letter: refused before a send is counted, as the email sign-in does.
    if (!this.mail.enabled) throw apiError(503, 'auth.reauth_code_unavailable');
    const decision = await this.limiter.consume(buckets(SEND_LIMITS, userId));
    if (!decision.allowed) throw tooMany('auth.too_many_reauth_codes', decision.retryAfterMs);

    const code = generateReauthCode();
    const expiresAt = new Date(Date.now() + CODE_TTL_MS);
    const { refreshSecret } = this.sessions.secrets();
    const stored = await this.repository.storeCode(
      userId,
      sessionId,
      hashReauthCode(refreshSecret, sessionId, code),
      expiresAt,
    );
    if (!stored) throw apiError(401, 'auth.unauthorized');

    const origin = appPublicUrl({
      APP_PUBLIC_URL: this.config.get('APP_PUBLIC_URL', { infer: true }),
    });
    // users_locale_check constrains the column, so the string read is a Locale.
    const letter = reauthCodeLetter(letterLocale(account.locale as Locale | null, acceptLanguage), {
      code,
      ttlMinutes: REAUTH_CODE_TTL_MINUTES,
      securityUrl: `${origin}/settings/security`,
      logoUrl: `${origin}/brand/logo-light-640.png`,
      productName: await settingsProductName(this.settings),
    });
    // MailService.send never rejects; a lost letter only means the user asks again in a minute.
    await this.mail.send('reauth-code', {
      to: account.email,
      ...letter,
      idempotencyKey: `reauth-code/${sessionId}/${String(expiresAt.getTime())}`,
    });
    this.logger.log(`Re-authentication code sent user=${userId} session=${sessionId}`);
    return { expiresAt: expiresAt.toISOString(), resendAfterSeconds: RESEND_AFTER_MS / SECOND_MS };
  }

  /**
   * Checks the proof and opens a fresh window. The attempt is counted against the failure budget
   * before the check, atomically, so parallel guesses cannot slip past it; a right proof is given
   * back, so only failures use the budget up.
   */
  async reauthenticate(caller: ReauthCaller, body: ReauthRequest): Promise<ReauthResponse> {
    const { userId, sessionId } = caller;
    const account = await this.requireAccount(userId);
    const method = reauthMethodOf(account);
    const proof = (method === 'password' ? body.password : body.code) ?? undefined;
    if (proof === undefined) throw apiError(409, 'auth.reauth_method_unavailable');

    const decision = await this.limiter.consumeAttempt(buckets(FAILURE_LIMITS, userId));
    if (!decision.allowed) {
      // One `throttled` row per window, not one per refused request: a stolen session hammering
      // the route must not grow the journal without bound.
      const firstRefusal = await this.limiter.consume(buckets(THROTTLED_AUDIT_LIMITS, userId));
      if (firstRefusal.allowed) {
        await this.repository.transaction((tx) => this.journal(tx, caller, method, 'throttled'));
      }
      throw tooMany('auth.too_many_reauth_attempts', decision.retryAfterMs);
    }

    const at = new Date();
    // A password is checked before the transaction (argon2 is slow); a code under the row lock.
    const passwordValid =
      method === 'password' ? await verify(account.passwordHash, proof).catch(() => false) : false;
    const expectedCode =
      method === 'email_code'
        ? hashReauthCode(this.sessions.secrets().refreshSecret, sessionId, proof)
        : null;

    // The proof, the window and the journal row commit together; the refusal is thrown after the
    // commit, so a wrong code's counted attempt and its audit row are kept.
    const outcome = await this.repository.transaction(async (tx) => {
      const valid =
        expectedCode === null
          ? passwordValid
          : (await this.repository.checkCode(tx, userId, sessionId, (hash) =>
              digestsEqual(expectedCode, hash),
            )) === 'accepted';
      const result: ReauthOutcome = !valid
        ? 'failure'
        : (await this.repository.markReauthenticated(tx, userId, sessionId, DB_METHOD[method], at))
          ? 'success'
          : 'session_gone';
      await this.journal(tx, caller, method, result);
      return result;
    });

    if (outcome === 'session_gone') throw apiError(401, 'auth.unauthorized');
    if (outcome === 'failure') {
      this.logger.log(`Re-authentication failed user=${userId} method=${method}`);
      throw apiError(403, 'auth.reauth_invalid');
    }
    await this.limiter.release(decision.receipt);
    return { method, expiresAt: new Date(at.getTime() + REAUTH_WINDOW_MS).toISOString() };
  }

  /** One `auth.reauth` journal row per proof, whatever became of it. Never the proof itself. */
  private journal(
    tx: Prisma.TransactionClient,
    { userId, sessionId, request }: ReauthCaller,
    method: ReauthMethod,
    outcome: ReauthOutcome,
  ): Promise<unknown> {
    return this.requireAudit().record(tx, {
      actor: { kind: 'user', userId, sessionId },
      action: 'auth.reauth',
      target: { type: 'session', id: sessionId },
      meta: { outcome, method },
      request,
    });
  }

  private requireAudit(): AuditService {
    // Fail closed: a re-authentication that cannot be journaled does not happen.
    if (!this.audit) throw apiError(503, 'service.unavailable');
    return this.audit;
  }

  private async requireAccount(userId: string): Promise<ReauthAccount> {
    const account = await this.repository.findAccount(userId);
    if (!account) throw apiError(401, 'auth.unauthorized');
    return account;
  }
}
