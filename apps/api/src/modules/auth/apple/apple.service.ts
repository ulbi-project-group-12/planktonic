import { randomBytes } from 'node:crypto';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  type AppleNonceResponse,
  type AppleSignInRequest,
  errorMessage,
  type ExternalRateLimitResponse,
  type ExternalSigninRefusedResponse,
  type Locale,
  type LoginTwoFactorRequiredResponse,
} from '@app/contracts';
import { decodeTwoFactorKey, type Env } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';
import { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import { type ExternalLoginRefusal, resolveExternalLogin } from '../external/external-signin.js';
import { GithubOAuthConnection } from '../github/github.connection.js';
import { type IssuedSession, SessionIssuer } from '../session/session-issuer.js';
import type { SessionClient } from '../session/session-client.js';
import { TwoFactorService } from '../two-factor/two-factor.service.js';
import { type AppleIdentity, AppleIdentityTokenVerifier } from './apple-identity-token.verifier.js';
import { AppleAuthClient } from './apple.client.js';
import { APPLE_PROVIDER, AppleAccountRepository } from './apple.repository.js';
import {
  decryptAppleToken,
  encryptAppleToken,
  nonceKeyFromClaim,
  sha256Hex,
} from './apple.secrets.js';

const NONCE_TTL_MS = 10 * 60 * 1000;
const MINUTE = 60_000;

/** A nonce spends a Redis record; a sign-in a signature check, a call to Apple and maybe an account. */
export const APPLE_SIGNIN_LIMITS = {
  noncePerIp: { limit: 30, windowMs: 15 * MINUTE },
  signinPerIp: { limit: 30, windowMs: 15 * MINUTE },
} as const;

const REFUSAL_CODES = {
  no_verified_email: 'auth.external_no_verified_email',
  // Apple has no undeliverable alias (a relay address delivers); kept for the shared type.
  no_deliverable_email: 'auth.external_no_verified_email',
  email_unverified: 'auth.external_email_unverified',
  email_ambiguous: 'auth.external_email_ambiguous',
  unlinked: 'auth.external_unlinked',
  account_taken: 'auth.external_account_taken',
} as const satisfies Record<
  Exclude<ExternalLoginRefusal, 'deactivated'>,
  ExternalSigninRefusedResponse['code']
>;

export interface AppleRevocationReport {
  revoked: number;
  failed: number;
}

function tooManyRequests(retryAfterMs: number): HttpException {
  const code = 'auth.too_many_external_requests';
  const body: ExternalRateLimitResponse = {
    statusCode: 429,
    code,
    message: errorMessage(code),
    retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
  };
  return new HttpException(body, 429);
}

function deactivated(): HttpException {
  return apiError(401, 'auth.unauthorized', {
    message: 'The account is deactivated or no longer exists',
  });
}

/** "Ada Lovelace" from the parts Apple shared on the first authorization, or null. */
export function appleDisplayName(name: AppleSignInRequest['name']): string | null {
  const full = [name?.givenName, name?.familyName].filter(Boolean).join(' ').trim();
  return full || null;
}

/**
 * Sign in with Apple (UL-522) for the iOS app, the web and Android alike, on the shared
 * external-account rules (external-signin.ts): Apple's `sub` is the link key; the address (a real
 * one or a private relay address) matches or names an account only when Apple vouches for it.
 * An account with two-factor authentication gets the second-factor challenge.
 *
 * The authorization code is exchanged for Apple's refresh token, which is stored encrypted only so
 * that `revokeForUser` can end the authorization when the account is deleted (App Store guideline
 * 5.1.1(v)). The exchange is best effort: a sign-in Apple has proven does not fail because the
 * token endpoint did, and a later sign-in stores the token then.
 */
@Injectable()
export class AppleSignInService {
  private readonly logger = new Logger(AppleSignInService.name);

  constructor(
    private readonly verifier: AppleIdentityTokenVerifier,
    private readonly client: AppleAuthClient,
    private readonly connection: GithubOAuthConnection,
    private readonly repository: AppleAccountRepository,
    private readonly sessionIssuer: SessionIssuer,
    private readonly twoFactor: TwoFactorService,
    private readonly limiter: RateLimiter,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** `POST /api/auth/apple/nonce`. Stored under its SHA-256, the form the native apps send Apple. */
  async createNonce(ip: string): Promise<AppleNonceResponse> {
    this.requireConfigured();
    await this.consumeLimit(ip, 'apple:nonce:ip', APPLE_SIGNIN_LIMITS.noncePerIp);
    const nonce = randomBytes(32).toString('base64url');
    await this.connection.run((store) =>
      store.saveNonce(APPLE_PROVIDER, sha256Hex(nonce), NONCE_TTL_MS),
    );
    const webClientId = this.verifier.servicesId();
    return {
      nonce,
      webClientId,
      webRedirectUri: webClientId ? this.webRedirectUri() : null,
    };
  }

  /**
   * `POST /api/auth/apple`. Order matters: the signature first (an unsigned token spends
   * nothing), then the nonce, spent whatever happens next, so a token is good for one attempt.
   */
  async signIn(
    request: AppleSignInRequest,
    userAgent: string | undefined,
    locale: Locale,
    ip: string,
    client: SessionClient,
  ): Promise<IssuedSession> {
    this.requireConfigured();
    this.sessionIssuer.secrets();
    await this.consumeLimit(ip, 'apple:signin:ip', APPLE_SIGNIN_LIMITS.signinPerIp);

    const identity = await this.verifier.verify(request.identityToken);
    const nonce = identity?.nonce;
    const nonceValid =
      nonce !== undefined &&
      nonce !== null &&
      (await this.connection.run((store) =>
        store.takeNonce(APPLE_PROVIDER, nonceKeyFromClaim(nonce)),
      ));
    if (!identity || !nonceValid) throw apiError(401, 'auth.external_token_invalid');

    const resolution = await resolveExternalLogin(
      this.repository,
      {
        providerAccountId: identity.sub,
        login: identity.verifiedEmail ?? identity.sub,
        name: appleDisplayName(request.name),
        namePrefix: 'a',
        emails: () =>
          Promise.resolve(
            identity.verifiedEmail
              ? { identityEmail: identity.verifiedEmail, candidateEmails: [identity.verifiedEmail] }
              : 'no_verified_email',
          ),
      },
      locale,
    );
    if (!resolution.ok) {
      if (resolution.reason === 'deactivated') throw deactivated();
      throw apiError(403, REFUSAL_CODES[resolution.reason]);
    }

    // The code is single-use and lives five minutes: exchange it now, before a second-factor step.
    await this.storeRefreshToken(resolution.userId, identity, request.authorizationCode);

    const state = await this.repository.findSignInState(resolution.userId);
    if (!state) throw deactivated();
    if (state.totpEnabled) {
      const twoFactorTicket = await this.twoFactor.createExternalLoginChallenge(resolution.userId);
      const body: LoginTwoFactorRequiredResponse = {
        statusCode: 401,
        code: 'auth.two_factor_required',
        message: 'Two-factor authentication required',
        error: 'Unauthorized',
        twoFactorTicket,
      };
      throw new HttpException(body, 401);
    }

    const session = resolution.link
      ? await this.sessionIssuer.issueForExternalAccount(
          resolution.userId,
          APPLE_PROVIDER,
          resolution.link,
          userAgent,
          locale,
          client,
        )
      : await this.sessionIssuer.issueIfActive(resolution.userId, userAgent, locale, client);
    if (!session) throw deactivated();
    return session;
  }

  /**
   * Revokes every Apple authorization stored for the user and forgets the tokens that Apple
   * accepted. For the account deletion (UL-566), before the user row goes: the rows cascade with
   * it. A failed call keeps its row, so the caller can report or retry it.
   */
  async revokeForUser(userId: string): Promise<AppleRevocationReport> {
    const report: AppleRevocationReport = { revoked: 0, failed: 0 };
    const tokens = await this.repository.findRefreshTokens(userId);
    if (tokens.length === 0) return report;
    const key = this.encryptionKey();
    for (const stored of tokens) {
      let outcome: 'revoked' | 'failed';
      try {
        if (!key) throw new Error('TWO_FACTOR_ENCRYPTION_KEY is not configured');
        const token = decryptAppleToken(stored.tokenEncrypted, key);
        outcome = await this.client.revoke(token, stored.clientId);
      } catch (error) {
        this.logger.warn(`Apple token revocation failed: ${describe(error)}`);
        outcome = 'failed';
      }
      if (outcome === 'revoked') {
        await this.repository.deleteRefreshToken(stored.id);
        report.revoked += 1;
      } else {
        report.failed += 1;
      }
    }
    return report;
  }

  private async storeRefreshToken(
    userId: string,
    identity: AppleIdentity,
    code: string,
  ): Promise<void> {
    const key = this.encryptionKey();
    if (!key) {
      this.logger.warn('Apple refresh token not stored: TWO_FACTOR_ENCRYPTION_KEY is not set');
      return;
    }
    const redirectUri =
      identity.audience === this.verifier.servicesId() ? this.webRedirectUri() : null;
    try {
      const refreshToken = await this.client.exchangeCode(code, identity.audience, redirectUri);
      if (!refreshToken) {
        this.logger.warn('Apple refused the authorization code; no refresh token stored');
        return;
      }
      await this.repository.saveRefreshToken({
        userId,
        providerAccountId: identity.sub,
        clientId: identity.audience,
        tokenEncrypted: encryptAppleToken(refreshToken, key),
      });
    } catch (error) {
      this.logger.warn(`Apple code exchange failed: ${describe(error)}`);
    }
  }

  private webRedirectUri(): string | null {
    // Optional in the env schema: the iOS-only setup has no web return URL.
    const value: string | undefined = this.config.get('APPLE_SIGNIN_WEB_REDIRECT_URI', {
      infer: true,
    });
    return value ?? null;
  }

  private encryptionKey(): Buffer | null {
    const encoded = this.config.get('TWO_FACTOR_ENCRYPTION_KEY', { infer: true });
    return encoded ? decodeTwoFactorKey(encoded) : null;
  }

  private requireConfigured(): void {
    if (!this.verifier.isConfigured()) throw apiError(503, 'auth.external_unavailable');
  }

  private async consumeLimit(
    ip: string,
    scope: string,
    rule: { limit: number; windowMs: number },
  ): Promise<void> {
    const decision = await this.limiter.consume([
      { scope: `${scope}:${String(rule.windowMs)}`, subject: ip, ...rule },
    ]);
    if (!decision.allowed) throw tooManyRequests(decision.retryAfterMs);
  }
}

/** An error's class and message, never a token: Apple's answers carry none in their errors. */
function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
}
