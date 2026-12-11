import { randomUUIDv7 } from 'node:crypto';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  EMAIL_VERIFICATION_RESEND_AFTER_SECONDS,
  type Locale,
  type EmailVerificationRateLimitResponse,
  errorMessage,
} from '@app/contracts';
import { appPublicUrl, type Env } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';
import { letterLocale } from '../../../core/mail/mail-locale.js';
import { MailService } from '../../../core/mail/mail.service.js';
import { emailVerificationLetter } from '../../../core/mail/templates/email-verification.js';
import type { RateLimitBucket } from '../../../core/rate-limit/rate-limit.store.js';
import { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import { settingsProductName } from '../../../core/settings/settings.product-name.js';
import { SettingsService } from '../../../core/settings/settings.service.js';
import type { AuthenticatedUser } from '../auth.request.js';
import { generateLinkToken, hashLinkToken } from '../email-link/email-link.secrets.js';
import { EmailVerificationRepository } from './email-verification.repository.js';

const HOUR = 60 * 60_000;

/**
 * Tunables of UL-158 that are not settings. The lifetime (`access.email_verification_ttl_hours`)
 * and the resend limits (`rate_limits.email_verification`) are system settings since UL-545;
 * docs/mail.md lists them.
 */
export const EMAIL_VERIFICATION_LIMITS = {
  resendAfterSeconds: EMAIL_VERIFICATION_RESEND_AFTER_SECONDS,
} as const;

export interface ResendContext {
  ip: string;
  acceptLanguage?: string;
}

export interface PreparedVerification {
  id: string;
  token: string;
  tokenHash: string;
  expiresAt: Date;
}

function buckets(
  scope: string,
  subject: string,
  limits: readonly { limit: number; windowMs: number }[],
): RateLimitBucket[] {
  return limits.map(({ limit, windowMs }) => ({
    scope: `${scope}:${String(windowMs)}`,
    subject,
    limit,
    windowMs,
  }));
}

function tooMany(retryAfterMs: number): HttpException {
  const body: EmailVerificationRateLimitResponse = {
    statusCode: 429,
    code: 'auth.too_many_email_verification_requests',
    message: errorMessage('auth.too_many_email_verification_requests'),
    retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
  };
  return new HttpException(body, 429);
}

/**
 * Email confirmation (UL-158): a letter with a one-time link. Registration issues the first
 * token in the account's own transaction; the resend route supersedes it. The confirm route is
 * not rate limited: the token has 256 bits and cannot be guessed, and the lookup is an indexed
 * read, so there is nothing to protect with a limit.
 */
@Injectable()
export class EmailVerificationService {
  private readonly logger = new Logger('EmailVerification');

  constructor(
    private readonly repository: EmailVerificationRepository,
    private readonly mail: MailService,
    private readonly limiter: RateLimiter,
    private readonly config: ConfigService<Env, true>,
    private readonly settings: SettingsService,
  ) {}

  /** The token pair for a new letter: the random part for the link, its hash for the table. */
  prepare(): PreparedVerification {
    const token = generateLinkToken();
    return {
      id: randomUUIDv7(),
      token,
      tokenHash: hashLinkToken(token),
      expiresAt: new Date(
        Date.now() + this.settings.get('access.email_verification_ttl_hours') * HOUR,
      ),
    };
  }

  /**
   * Sends the letter of an already-stored token. The token travels in the fragment: browsers
   * never send fragments, so it reaches no access log and no Referer. Never throws, as
   * MailService.send does not: a lost letter only means the user resends.
   */
  async sendLetter(
    user: { id: string; email: string; locale: Locale | null },
    prepared: PreparedVerification,
    acceptLanguage: string | undefined,
  ): Promise<void> {
    const origin = appPublicUrl({
      APP_PUBLIC_URL: this.config.get('APP_PUBLIC_URL', { infer: true }),
    });
    const rendered = emailVerificationLetter(letterLocale(user.locale, acceptLanguage), {
      url: `${origin}/verify-email#${prepared.token}`,
      logoUrl: `${origin}/brand/logo-light-640.png`,
      ttlHours: this.settings.get('access.email_verification_ttl_hours'),
      productName: await settingsProductName(this.settings),
    });
    await this.mail.send('email-verification', {
      to: user.email,
      ...rendered,
      idempotencyKey: `email-verification/${prepared.id}`,
    });
  }

  get mailEnabled(): boolean {
    return this.mail.enabled;
  }

  /**
   * Spends one slot of the client-side letter quota for registration's first letter. False means
   * the account may still be created, but no token or letter leaves with it; the person can use
   * the ordinary resend once the window moves on. Redis failures are left to the caller:
   * registration skips the first letter rather than blocking the account.
   */
  async consumeInitialLetter(ip: string): Promise<boolean> {
    const decision = await this.limiter.consume(
      buckets(
        'email-verification:letters:ip',
        ip,
        this.settings.get('rate_limits.email_verification').resendPerIp,
      ),
    );
    return decision.allowed;
  }

  /**
   * The first letter of a just-created account. The client quota is spent only here — after the
   * account exists — so a registration that dies of a taken address costs the shared IP budget
   * nothing, and there is no refund to mistime. Over the quota, or without Redis, the account
   * simply starts without a letter: the ordinary resend is the way in. Never throws: the account
   * is already written when this runs, and a lost first letter only means the person resends.
   */
  async issueFirstLetter(
    user: { id: string; email: string; locale: Locale | null },
    context: ResendContext,
  ): Promise<void> {
    let allowed: boolean;
    try {
      allowed = await this.consumeInitialLetter(context.ip);
    } catch {
      // Registration must not depend on Redis. Without the shared counter the safe answer is
      // simply not to send the first letter; the ordinary resend becomes available with Redis.
      return;
    }
    if (!allowed) return;
    const prepared = this.prepare();
    try {
      await this.writeLiveToken(user.id, prepared, context.ip);
    } catch {
      // The account exists already, so a lost token write must not fail the registration:
      // the ordinary resend writes a fresh one.
      this.logger.warn(`First verification token of user=${user.id} could not be written`);
      return;
    }
    // After the answer and never in it: mail latency must not hold the registration, and a
    // lost letter only means the user resends from the confirmation screen.
    void this.sendLetter(user, prepared, context.acceptLanguage).catch(() => {
      this.logger.warn(`First verification letter of user=${user.id} could not be sent`);
    });
  }

  /**
   * The resend route: rate limited per account and per client before anything else, then a new
   * token replaces the live one and its letter goes out after the answer. An account that is
   * already confirmed (a second tab won the race) gets the same answer but no letter.
   */
  async resend(
    user: AuthenticatedUser,
    context: ResendContext,
  ): Promise<{ resendAfterSeconds: number }> {
    if (!this.mail.enabled) throw apiError(503, 'auth.email_verification_unavailable');

    const decision = await this.limiter.consume([
      ...buckets(
        'email-verification:resend:user',
        user.id,
        this.settings.get('rate_limits.email_verification').resendPerUser,
      ),
      ...buckets(
        'email-verification:letters:ip',
        context.ip,
        this.settings.get('rate_limits.email_verification').resendPerIp,
      ),
    ]);
    if (!decision.allowed) throw tooMany(decision.retryAfterMs);

    void this.replaceAndSend(user, context).catch(() => {
      this.logger.warn('Verification letter could not be issued');
    });
    return { resendAfterSeconds: EMAIL_VERIFICATION_LIMITS.resendAfterSeconds };
  }

  private writeLiveToken(
    userId: string,
    prepared: PreparedVerification,
    ip: string,
  ): Promise<unknown> {
    return this.repository.replaceLiveToken(
      {
        id: prepared.id,
        userId,
        tokenHash: prepared.tokenHash,
        requestIp: ip || null,
        expiresAt: prepared.expiresAt,
      },
      new Date(),
    );
  }

  private async replaceAndSend(
    user: { id: string; email: string; locale: string | null; emailVerified: boolean },
    context: ResendContext,
  ): Promise<void> {
    if (user.emailVerified) return;
    const prepared = this.prepare();
    await this.writeLiveToken(user.id, prepared, context.ip);
    this.logger.log(`Verification token issued user=${user.id} verification=${prepared.id}`);
    // users_locale_check constrains the column, so the string the verifier read is a Locale.
    await this.sendLetter(
      { ...user, locale: user.locale as Locale | null },
      prepared,
      context.acceptLanguage,
    );
  }

  /**
   * Spends the token of a link. A used token is a conflict of its own — the account is already
   * confirmed, so the client can send the person straight to the app.
   */
  async confirm(token: string): Promise<void> {
    const result = await this.repository.spend(hashLinkToken(token));
    switch (result.outcome) {
      case 'spent':
        this.logger.log(
          `Email confirmed user=${result.userId} verification=${result.verificationId}`,
        );
        return;
      case 'used':
        throw apiError(409, 'auth.email_verification_used');
      case 'invalid':
        throw apiError(410, 'auth.email_verification_invalid');
    }
  }
}
