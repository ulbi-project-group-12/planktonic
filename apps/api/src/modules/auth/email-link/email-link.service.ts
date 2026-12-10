import type { SessionClient } from '../session/session-client.js';
import { randomUUIDv7 } from 'node:crypto';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  EMAIL_LINK_TTL_MINUTES,
  type EmailLinkRateLimitResponse,
  type EmailLinkRequest,
  type EmailLinkRequestResponse,
  type EmailLinkVerifyRequest,
  errorMessage,
  type LoginTwoFactorRequiredResponse,
} from '@app/contracts';
import { appPublicUrl, type Env } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';
import { requestLocale } from '../../../core/i18n/request-locale.js';
import { letterLocale } from '../../../core/mail/mail-locale.js';
import { MailService } from '../../../core/mail/mail.service.js';
import { productName } from '../../../core/mail/product-name.js';
import { signInLinkLetter } from '../../../core/mail/templates/sign-in-link.js';
import type { RateLimitBucket } from '../../../core/rate-limit/rate-limit.store.js';
import { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import {
  type IssuedSession,
  type PreparedSession,
  SessionIssuer,
} from '../session/session-issuer.js';
import { prepareEmailLinkLoginChallenge } from '../two-factor/login-challenge.js';
import { EmailLinkRepository } from './email-link.repository.js';
import { safeNextPath } from './next-path.js';
import {
  digestsEqual,
  generateLinkCode,
  generateLinkToken,
  hashLinkCode,
  hashLinkToken,
} from './email-link.secrets.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Tunables of UL-458, in one place (docs/mail.md lists them). */
export const EMAIL_LINK_LIMITS = {
  ttlMs: EMAIL_LINK_TTL_MINUTES * MINUTE,
  /** Wrong codes one link takes before its code stops working (its token still works). */
  codeAttemptsPerLink: 5,
  /** Wrong codes all of a user's links take in 24 h before codes stop being checked at all. */
  wrongCodesPerDay: 15,
  /**
   * The request route answers no faster than this, so a known address (a few more statements)
   * and an unknown one take the same time. The letter goes out after the answer.
   */
  minRequestMs: 400,
  requestPerEmail: [
    { limit: 3, windowMs: 15 * MINUTE },
    { limit: 10, windowMs: DAY },
  ],
  requestPerIp: [
    { limit: 10, windowMs: 15 * MINUTE },
    { limit: 50, windowMs: DAY },
  ],
  verifyPerIp: [{ limit: 30, windowMs: 15 * MINUTE }],
} as const;

const USER_AGENT_MAX_LENGTH = 512;

interface Spent {
  session: PreparedSession;
  nextPath: string | null;
  access: 'session' | 'two_factor_challenge';
  twoFactorTicket: string;
}

export interface RequestContext {
  ip: string;
  userAgent?: string;
  acceptLanguage?: string;
  /** Who gets the session's refresh token (UL-492); the web when unset. */
  client?: SessionClient;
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

function tooMany(code: EmailLinkRateLimitResponse['code'], retryAfterMs: number): HttpException {
  const body: EmailLinkRateLimitResponse = {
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

/**
 * Passwordless sign-in (UL-458): a letter with a link and a 6-digit code, either of which starts
 * an ordinary session (SessionIssuer). The design follows the team tracker's ADR 0021.
 */
@Injectable()
export class EmailLinkService {
  private readonly logger = new Logger('EmailLink');

  constructor(
    private readonly repository: EmailLinkRepository,
    private readonly sessions: SessionIssuer,
    private readonly mail: MailService,
    private readonly limiter: RateLimiter,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async request(
    { email, next }: EmailLinkRequest,
    context: RequestContext,
  ): Promise<EmailLinkRequestResponse> {
    if (!this.mail.enabled) throw apiError(503, 'auth.email_link_unavailable');
    const { refreshSecret } = this.sessions.secrets();
    const started = Date.now();

    const decision = await this.limiter.consume([
      ...buckets(
        'email-link:request:email',
        email.trim().toLowerCase(),
        EMAIL_LINK_LIMITS.requestPerEmail,
      ),
      ...buckets('email-link:request:ip', context.ip, EMAIL_LINK_LIMITS.requestPerIp),
    ]);
    if (!decision.allowed)
      throw tooMany('auth.too_many_email_link_requests', decision.retryAfterMs);

    // Everything that depends on the account (the lookup, the user-row lock, the letter) runs
    // after the answer, so neither the body nor the timing tells whether the address exists.
    void this.issueAndSend(email, next, refreshSecret, context).catch(() => {
      this.logger.warn('Sign-in link could not be issued');
    });
    const remaining = EMAIL_LINK_LIMITS.minRequestMs - (Date.now() - started);
    if (remaining > 0) await delay(remaining);
    return { expiresInMinutes: EMAIL_LINK_TTL_MINUTES };
  }

  private async issueAndSend(
    email: string,
    next: string | undefined,
    refreshSecret: string,
    context: RequestContext,
  ): Promise<void> {
    const user = await this.repository.findActiveUserByEmail(email);
    if (!user) return;
    const now = new Date();
    const id = randomUUIDv7();
    const token = generateLinkToken();
    const code = generateLinkCode();
    await this.repository.replaceLiveLink(
      {
        id,
        userId: user.id,
        tokenHash: hashLinkToken(token),
        codeHash: hashLinkCode(refreshSecret, id, code),
        nextPath: safeNextPath(next),
        requestIp: context.ip || null,
        requestUserAgent: context.userAgent?.slice(0, USER_AGENT_MAX_LENGTH) ?? null,
        expiresAt: new Date(now.getTime() + EMAIL_LINK_LIMITS.ttlMs),
      },
      now,
    );
    this.logger.log(`Sign-in link issued user=${user.id} link=${id}`);
    const origin = appPublicUrl({
      APP_PUBLIC_URL: this.config.get('APP_PUBLIC_URL', { infer: true }),
    });
    // The token goes in the fragment: browsers never send it, so it reaches no access log
    // (Traefik records paths and queries) and no Referer. `next` stays in the database for the
    // same reason (an invite path carries the invite token); verify returns it.
    // The recipient's saved language; the request's for an account that has none yet (UL-451).
    const rendered = signInLinkLetter(letterLocale(user.locale, context.acceptLanguage), {
      url: `${origin}/login/link#${token}`,
      logoUrl: `${origin}/brand/logo-light-640.png`,
      code,
      ttlMinutes: EMAIL_LINK_TTL_MINUTES,
      productName: await productName(this.config.get('PRODUCT_NAME', { infer: true })),
    });
    // MailService.send never rejects; a lost letter only means the user asks again.
    await this.mail.send('sign-in-link', {
      // The address as the account has it: a local part may be case-sensitive.
      to: user.email,
      ...rendered,
      idempotencyKey: `sign-in-link/${id}`,
    });
  }

  async verify(
    body: EmailLinkVerifyRequest,
    context: RequestContext,
  ): Promise<IssuedSession & { next?: string }> {
    const { refreshSecret } = this.sessions.secrets();
    const decision = await this.limiter.consume(
      buckets('email-link:verify:ip', context.ip, EMAIL_LINK_LIMITS.verifyPerIp),
    );
    if (!decision.allowed)
      throw tooMany('auth.too_many_email_link_attempts', decision.retryAfterMs);

    // Spending the link, confirming the address and inserting the session commit together: the
    // tokens are signed beforehand, so a failure on the way leaves the link usable for a retry.
    const spent =
      'token' in body
        ? await this.spendToken(body.token, context)
        : await this.spendCode(body.email, body.code, refreshSecret, context);
    if (!spent) throw apiError(400, 'auth.email_link_invalid');

    // Checked when stored and again here, so a row written under older rules cannot redirect.
    const next = safeNextPath(spent.nextPath ?? undefined);
    if (spent.access === 'two_factor_challenge') {
      const challenge: LoginTwoFactorRequiredResponse = {
        statusCode: 401,
        code: 'auth.two_factor_required',
        message: 'Two-factor authentication required',
        error: 'Unauthorized',
        twoFactorTicket: spent.twoFactorTicket,
      };
      throw new HttpException(challenge, 401);
    }

    const { accessToken, refreshToken, sessionId } = spent.session;
    const session = { accessToken, refreshToken, sessionId };
    return next ? { ...session, next } : session;
  }

  private async spendToken(token: string, context: RequestContext): Promise<Spent | null> {
    const link = await this.repository.findByTokenHash(hashLinkToken(token));
    if (!link) return null;
    const session = await this.sessions.prepare(link.userId, context.userAgent, context.client);
    const { ticket, challenge } = prepareEmailLinkLoginChallenge(link.userId);
    const spent = await this.repository.claim(
      link.id,
      session.row,
      requestLocale(context.acceptLanguage),
      challenge,
    );
    if (!spent) return null;
    this.logger.log(`Sign-in link used user=${link.userId} link=${link.id} via=token`);
    return { session, nextPath: spent.nextPath, access: spent.access, twoFactorTicket: ticket };
  }

  private async spendCode(
    email: string,
    code: string,
    secret: string,
    context: RequestContext,
  ): Promise<Spent | null> {
    const userId = (await this.repository.findActiveUserByEmail(email))?.id;
    if (!userId) return null;
    const session = await this.sessions.prepare(userId, context.userAgent, context.client);
    const { ticket, challenge } = prepareEmailLinkLoginChallenge(userId);
    const result = await this.repository.spendCode(userId, {
      session: session.row,
      challenge,
      locale: requestLocale(context.acceptLanguage),
      maxAttemptsPerLink: EMAIL_LINK_LIMITS.codeAttemptsPerLink,
      maxWrongPerDay: EMAIL_LINK_LIMITS.wrongCodesPerDay,
      // Links live minutes, so every wrong code of the last day sits on a link created no more
      // than a day plus one lifetime ago.
      lookbackMs: DAY + EMAIL_LINK_LIMITS.ttlMs,
      matches: (link) => digestsEqual(hashLinkCode(secret, link.id, code), link.codeHash),
    });
    switch (result.outcome) {
      case 'used':
        this.logger.log(`Sign-in link used user=${userId} link=${result.linkId} via=code`);
        return {
          session,
          nextPath: result.nextPath,
          access: result.access,
          twoFactorTicket: ticket,
        };
      case 'wrong':
        this.logger.log(`Wrong sign-in code link=${result.linkId}`);
        return null;
      case 'locked':
        this.logger.warn(`Sign-in codes locked for 24 h user=${userId}: too many wrong codes`);
        return null;
      case 'none':
        return null;
    }
  }
}
