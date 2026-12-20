import { createHash, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { Locale } from '@app/contracts';
import type { Env } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';
import { SettingsService } from '../../../core/settings/settings.service.js';
import { SessionClient } from './session-client.js';
import {
  type CreateSessionData,
  type PasskeyUse,
  SessionRepository,
} from './session.repository.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface IssuedSession {
  accessToken: string;
  refreshToken: string;
  sessionId: string;
}

/** Signed tokens plus the sessions row that makes them valid, not written yet. */
export interface PreparedSession extends IssuedSession {
  row: CreateSessionData;
}

/**
 * Starts a device session for a user who has just proved who they are: a sessions row with the
 * refresh token's hash, a refresh token living `session.refresh_ttl_days` (7 by default) for the cookie and a 15-minute access token. Every
 * sign-in method (password, email link) ends here, so refresh, logout and the guard see one kind
 * of session.
 */
@Injectable()
export class SessionIssuer {
  constructor(
    private readonly sessionRepository: SessionRepository,
    private readonly jwt: JwtService,
    private readonly config: ConfigService<Env>,
    private readonly settings: SettingsService,
  ) {}

  /** Throws 503 when the signing secrets are missing; callers check this before any work. */
  secrets(): { accessSecret: string; refreshSecret: string } {
    const accessSecret = this.config.get('JWT_ACCESS_SECRET', { infer: true });
    const refreshSecret = this.config.get('JWT_REFRESH_SECRET', { infer: true });
    if (!accessSecret || !refreshSecret) {
      throw apiError(503, 'service.unavailable', { message: 'Login is unavailable' });
    }
    return { accessSecret, refreshSecret };
  }

  /**
   * The access token of an impersonation session (UL-550, ADR-0007 §7.1): it lives exactly as long
   * as the session (at most 30 minutes) and no refresh token exists for it, so it can never be
   * extended. The verifier still checks the session, the parent and the switch on every request.
   */
  signImpersonationAccess(userId: string, sessionId: string, expiresAt: Date): Promise<string> {
    const { accessSecret } = this.secrets();
    return this.jwt.signAsync(
      { sub: userId, sid: sessionId, exp: Math.floor(expiresAt.getTime() / 1000) },
      { secret: accessSecret, algorithm: 'HS256' },
    );
  }

  /** `fillLocale`: saved with the session for an account that has no language yet (UL-451). */
  async issue(userId: string, userAgent?: string, fillLocale?: Locale): Promise<IssuedSession> {
    const { row, ...session } = await this.prepare(userId, userAgent);
    await this.sessionRepository.create(row, fillLocale);
    return session;
  }

  /**
   * A session written only while the account is active (SessionRepository.createIfUserActive);
   * `null` when it was deactivated after the caller checked it.
   */
  async issueIfActive(
    userId: string,
    userAgent?: string,
    fillLocale?: Locale,
    client: SessionClient = SessionClient.WEB,
  ): Promise<IssuedSession | null> {
    const { row, ...session } = await this.prepare(userId, userAgent, client);
    const created = await this.sessionRepository.createIfUserActive(row, fillLocale);
    return created ? session : null;
  }

  /**
   * A password login's session: written only if the account still has the verified password hash
   * and the two-factor setting the caller verified (see SessionRepository.createIfPasswordUnchanged).
   * Null when either changed after verification — including the password being dropped by the
   * first email-link sign-in (UL-468).
   */
  async issueForPassword(
    userId: string,
    verifiedPasswordHash: string,
    userAgent: string | undefined,
    fillLocale: Locale | undefined,
    verifiedTwoFactorGeneration: number | null,
    client: SessionClient = SessionClient.WEB,
  ): Promise<IssuedSession | null> {
    const { row, ...session } = await this.prepare(userId, userAgent, client);
    const created = await this.sessionRepository.createIfPasswordUnchanged(
      row,
      verifiedPasswordHash,
      fillLocale,
      verifiedTwoFactorGeneration,
    );
    return created ? session : null;
  }

  /**
   * An email-link second-factor session: written only while the exact enabled two-factor setting
   * whose factor was verified is still enabled and the login challenge is still there to spend
   * (SessionRepository.createIfTwoFactorUnchanged).
   */
  async issueForEmailLink(
    userId: string,
    challengeId: string,
    userAgent: string | undefined,
    fillLocale: Locale | undefined,
    verifiedTwoFactorGeneration: number,
    client: SessionClient = SessionClient.WEB,
  ): Promise<IssuedSession | null> {
    const { row, ...session } = await this.prepare(userId, userAgent, client);
    const created = await this.sessionRepository.createIfTwoFactorUnchanged(
      row,
      challengeId,
      fillLocale,
      verifiedTwoFactorGeneration,
    );
    return created ? session : null;
  }

  /**
   * A passkey sign-in's session, written in one transaction with the passkey's use
   * (SessionRepository.createIfPasskeyRecorded). `null` when the passkey was removed, used again
   * with the same counter, or the account deactivated after the verification.
   */
  async issueForPasskey(
    userId: string,
    use: PasskeyUse,
    userAgent: string | undefined,
    fillLocale: Locale | undefined,
    client: SessionClient = SessionClient.WEB,
  ): Promise<IssuedSession | null> {
    const { row, ...session } = await this.prepare(userId, userAgent, client);
    const created = await this.sessionRepository.createIfPasskeyRecorded(row, use, fillLocale);
    return created ? session : null;
  }

  /**
   * An external-account login's session: written only while the exact provider link row that
   * authorized the sign-in ticket still belongs to this active user. `null` when the link or
   * the account was revoked between the OAuth callback and the ticket completion — including an
   * unlink followed by a re-link, which creates a different row.
   */
  async issueForExternalAccount(
    userId: string,
    provider: string,
    link: { id: string; providerAccountId: string },
    userAgent?: string,
    fillLocale?: Locale,
    client: SessionClient = SessionClient.WEB,
  ): Promise<IssuedSession | null> {
    const { row, ...session } = await this.prepare(userId, userAgent, client);
    const created = await this.sessionRepository.createIfExternalAccountCurrent(
      row,
      provider,
      link,
      fillLocale,
    );
    return created ? session : null;
  }

  /**
   * Signs the tokens of a new session without writing it: the caller inserts `row` inside its own
   * transaction, so the session exists only if whatever else that transaction does commits too.
   * `client` is who gets the refresh token and how (UL-492, `deliverRefreshToken`).
   */
  async prepare(
    userId: string,
    userAgent?: string,
    client: SessionClient = SessionClient.WEB,
  ): Promise<PreparedSession> {
    const { accessSecret, refreshSecret } = this.secrets();
    const sessionId = randomUUID();
    const jti = randomUUID();
    const expiresAt = new Date(Date.now() + this.settings.get('session.refresh_ttl_days') * DAY_MS);

    const refreshToken = await this.jwt.signAsync(
      { sub: userId, sid: sessionId, jti, exp: Math.floor(expiresAt.getTime() / 1000) },
      { secret: refreshSecret, algorithm: 'HS256' },
    );
    const refreshTokenHash = createHash('sha256').update(refreshToken).digest('hex');

    const { browser, os } = parseUserAgent(userAgent);
    const row: CreateSessionData = {
      id: sessionId,
      userId,
      browser,
      os,
      refreshTokenHash,
      expiresAt,
      client,
    };

    const accessToken = await this.jwt.signAsync(
      { sub: userId, sid: sessionId },
      { secret: accessSecret, algorithm: 'HS256', expiresIn: '15m' },
    );
    return { accessToken, refreshToken, sessionId, row };
  }
}

export function parseUserAgent(userAgent?: string): { browser: string | null; os: string | null } {
  if (!userAgent) return { browser: null, os: null };

  const browserMatch =
    /(Edg|OPR|YaBrowser|CriOS|FxiOS)\/(\d+)/i.exec(userAgent) ??
    /(Chrome|Firefox|Safari|Edge|Opera)\/(\d+)/i.exec(userAgent);
  const [, browserName = '', matchedMajor = ''] = browserMatch ?? [];
  const browserAliases: Record<string, string> = {
    edg: 'Edge',
    opr: 'Opera',
    yabrowser: 'YaBrowser',
    crios: 'Chrome',
    fxios: 'Firefox',
  };
  // Safari names its release in `Version/17.4`; the number after `Safari/` is the WebKit build.
  const browserMajor =
    browserName.toLowerCase() === 'safari'
      ? (/Version\/(\d+)/i.exec(userAgent)?.[1] ?? matchedMajor)
      : matchedMajor;
  const browser = browserName
    ? `${browserAliases[browserName.toLowerCase()] ?? browserName} ${browserMajor}`
    : null;

  const osMatch =
    /Windows NT (\d+\.\d+)|Mac OS X (\d+[._]\d+)|Android (\d+)|iPhone OS (\d+[._]\d+)/i.exec(
      userAgent,
    );
  let os: string | null = null;
  if (osMatch) {
    if (osMatch[1]) os = `Windows ${osMatch[1]}`;
    else if (osMatch[2]) os = `macOS ${osMatch[2].replace(/_/g, '.')}`;
    else if (osMatch[3]) os = `Android ${osMatch[3]}`;
    else if (osMatch[4]) os = `iOS ${osMatch[4].replace(/_/g, '.')}`;
  } else if (/Linux/i.test(userAgent)) {
    os = 'Linux';
  }

  return { browser, os };
}
