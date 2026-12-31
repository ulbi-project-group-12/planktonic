import { randomUUIDv7 } from 'node:crypto';
import { HttpException, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  errorMessage,
  type Locale,
  type PasswordResetConfirmRequest,
  type PasswordResetConfirmResponse,
  type PasswordResetRateLimitResponse,
  type PasswordResetRequest,
  type PasswordResetRequestResponse,
} from '@app/contracts';
import { argon2id, hash } from 'argon2';
import { appPublicUrl, type Env } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';
import { letterLocale } from '../../../core/mail/mail-locale.js';
import { MailService } from '../../../core/mail/mail.service.js';
import { passwordChangedLetter } from '../../../core/mail/templates/password-changed.js';
import { passwordResetLetter } from '../../../core/mail/templates/password-reset.js';
import type { RateLimitBucket } from '../../../core/rate-limit/rate-limit.store.js';
import { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import { SessionSockets } from '../../../core/realtime/session-sockets.js';
import { settingsProductName } from '../../../core/settings/settings.product-name.js';
import { SettingsService } from '../../../core/settings/settings.service.js';
import { generateLinkToken, hashLinkToken } from '../email-link/email-link.secrets.js';
import { PasswordPolicyService } from '../password-policy.service.js';
import { parseUserAgent } from '../session/session-issuer.js';
import { TwoFactorRecoveryService } from '../two-factor/two-factor-recovery.service.js';
import { PasswordResetRepository } from './password-reset.repository.js';
import { VoiceRevocationService } from '../../voice/voice-revocation.service.js';

const MINUTE = 60_000;

/** Tunables of UL-754 that are not settings; docs/mail.md lists the ones that are. */
export const PASSWORD_RESET_LIMITS = {
  /**
   * The request route answers no faster than this, so a known address (a few more statements)
   * and an unknown one take the same time. The letter goes out after the answer.
   */
  minRequestMs: 400,
} as const;

const USER_AGENT_MAX_LENGTH = 512;

export interface PasswordResetContext {
  ip: string;
  userAgent?: string;
  acceptLanguage?: string;
  requestId?: string | null;
}

export interface PasswordResetUser {
  id: string;
  email: string;
  locale: Locale | null;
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

function tooMany(
  code: PasswordResetRateLimitResponse['code'],
  retryAfterMs: number,
): HttpException {
  const body: PasswordResetRateLimitResponse = {
    statusCode: 429,
    code,
    message: errorMessage(code),
    retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
  };
  return new HttpException(body, 429);
}

const delay = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

function unavailable(): HttpException {
  return apiError(503, 'auth.password_reset_unavailable');
}

function invalidToken(): HttpException {
  return apiError(410, 'auth.password_reset_invalid');
}

/**
 * Password reset by one-time email link (UL-754). Everything that depends on the account runs
 * after the answer, so neither the body nor the timing tells whether the address exists; every
 * token failure is the same 410; the token itself is never logged and lives only in the letter's
 * fragment link and the confirm POST body.
 */
@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger('PasswordReset');

  constructor(
    private readonly repository: PasswordResetRepository,
    private readonly mail: MailService,
    private readonly limiter: RateLimiter,
    private readonly config: ConfigService<Env, true>,
    private readonly settings: SettingsService,
    private readonly passwordPolicy: PasswordPolicyService,
    private readonly recovery: TwoFactorRecoveryService,
    @Optional() private readonly sockets?: SessionSockets,
    // From the global VoiceModule; absent only in auth tests that build AuthModule alone.
    @Optional() private readonly voice?: VoiceRevocationService,
  ) {}

  private limits() {
    return this.settings.get('rate_limits.password_reset');
  }

  private ttlMinutes(): number {
    return this.settings.get('access.password_reset_ttl_minutes');
  }

  private origin(): string {
    return appPublicUrl({
      APP_PUBLIC_URL: this.config.get('APP_PUBLIC_URL', { infer: true }),
    });
  }

  async request(
    { email }: PasswordResetRequest,
    context: PasswordResetContext,
  ): Promise<PasswordResetRequestResponse> {
    if (!this.mail.enabled) throw unavailable();
    const started = Date.now();

    const limits = this.limits();
    const decision = await this.limiter.consume([
      ...buckets(
        'password-reset:request:email',
        email.trim().toLowerCase(),
        limits.requestPerEmail,
      ),
      ...buckets('password-reset:request:ip', context.ip, limits.requestPerIp),
    ]);
    if (!decision.allowed)
      throw tooMany('auth.too_many_password_reset_requests', decision.retryAfterMs);

    // The lookup, the user-row lock and the letter run after the answer, so neither the body nor
    // the timing tells whether the address exists.
    void this.issueAndSend(email, context).catch(() => {
      this.logger.warn('Password reset could not be issued');
    });
    const remaining = PASSWORD_RESET_LIMITS.minRequestMs - (Date.now() - started);
    if (remaining > 0) await delay(remaining);
    return { expiresInMinutes: this.ttlMinutes() };
  }

  private async issueAndSend(email: string, context: PasswordResetContext): Promise<void> {
    const user = await this.repository.findActiveUserByEmail(email);
    if (!user) return;
    await this.issueForUser(user, context);
  }

  /** Reusable by UL-568; no public rate limit or email lookup here. */
  async issueForUser(user: PasswordResetUser, context: PasswordResetContext): Promise<boolean> {
    if (!this.mail.enabled) throw unavailable();
    const now = new Date();
    const ttlMinutes = this.ttlMinutes();
    const id = randomUUIDv7();
    const token = generateLinkToken();
    const stored = await this.repository.replaceLiveToken(
      {
        id,
        userId: user.id,
        tokenHash: hashLinkToken(token),
        requestIp: context.ip || null,
        requestUserAgent: context.userAgent?.slice(0, USER_AGENT_MAX_LENGTH) ?? null,
        expiresAt: new Date(now.getTime() + ttlMinutes * MINUTE),
      },
      now,
    );
    if (!stored) return false;
    this.logger.log(`Password reset issued user=${user.id} token=${id}`);
    const origin = this.origin();
    // The token goes in the fragment: browsers never send it, so it reaches no access log
    // (Traefik records paths and queries) and no Referer.
    const rendered = passwordResetLetter(letterLocale(user.locale, context.acceptLanguage), {
      url: `${origin}/reset-password#${token}`,
      ttlMinutes,
      logoUrl: `${origin}/brand/logo-light-640.png`,
      productName: await settingsProductName(this.settings),
    });
    // MailService.send never rejects; a lost letter only means the user asks again.
    return this.mail.send('password-reset', {
      // The address as the account has it: a local part may be case-sensitive.
      to: user.email,
      ...rendered,
      idempotencyKey: `password-reset/${id}`,
    });
  }

  async confirm(
    body: PasswordResetConfirmRequest,
    context: PasswordResetContext,
  ): Promise<PasswordResetConfirmResponse> {
    const decision = await this.limiter.consume(
      buckets('password-reset:confirm:ip', context.ip, this.limits().confirmPerIp),
    );
    if (!decision.allowed)
      throw tooMany('auth.too_many_password_reset_attempts', decision.retryAfterMs);

    const tokenHash = hashLinkToken(body.token);
    // A dead token is 410 whatever the password is, and costs no hashing. Consume remains the
    // atomic authority.
    if (!(await this.repository.isUsable(tokenHash))) throw invalidToken();

    await this.passwordPolicy.validate(body.password);
    const passwordHash = await hash(body.password, { type: argon2id });
    const outcome = await this.repository.consume(
      tokenHash,
      passwordHash,
      (tx, recovery) => this.recovery.recordCancelled(tx, recovery, context, 'password_reset'),
      (tx, userId, ids) => this.voice?.recordSessions(tx, userId, ids),
    );
    if (outcome.outcome === 'invalid') throw invalidToken();

    // After the commit: end the sockets of every revoked session, so a hijacker's open tabs die
    // at once on whichever replica they are connected to.
    for (const sessionId of outcome.revokedSessionIds) this.sockets?.disconnectSession(sessionId);
    this.logger.log(`Password reset user=${outcome.userId} token=${outcome.tokenId}`);

    // Not awaited: the rows are already cancelled, so a slow or lost Redis must not hold the answer.
    void this.recovery.removeJobs(outcome.cancelledRecoveryIds);

    // The notice is best-effort: the reset itself has already committed, and a lost letter is
    // only noise. It carries neither the token nor the password.
    void this.sendNotice(outcome, context).catch(() => {
      this.logger.warn(`Password-changed notice of user=${outcome.userId} could not be sent`);
    });
    const { passkeys, linked } = outcome.remaining;
    return {
      status: 'password_reset',
      remaining: { passkeys, linked: linked.map(({ provider }) => provider) },
    };
  }

  private async sendNotice(
    outcome: Extract<Awaited<ReturnType<PasswordResetRepository['consume']>>, { outcome: 'reset' }>,
    context: PasswordResetContext,
  ): Promise<void> {
    if (!this.mail.enabled) return;
    const when = `${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    const { browser, os } = parseUserAgent(context.userAgent);
    const deviceParts = [browser, os].filter((part) => part);
    const origin = this.origin();
    const rendered = passwordChangedLetter(letterLocale(outcome.locale, context.acceptLanguage), {
      when,
      device: deviceParts.length > 0 ? deviceParts.join(', ') : null,
      // Turning 2FA off leaves its recovery pending: then "it stays on" would be wrong.
      recoveryCancelled: outcome.cancelledRecoveryIds.length > 0 && outcome.twoFactorEnabled,
      remaining: outcome.remaining,
      securityUrl: `${origin}/settings/security`,
      logoUrl: `${origin}/brand/logo-light-640.png`,
      productName: await settingsProductName(this.settings),
    });
    await this.mail.send('password-changed', {
      to: outcome.email,
      ...rendered,
      // No natural entity id exists for this one-off operation; a fresh key per letter only
      // deduplicates the transport's own retries of this very send.
      idempotencyKey: `password-changed/${randomUUIDv7()}`,
    });
  }
}
