import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  APPLE_AUTHORIZATION_CODE_PATTERN,
  type AppleAndroidCompleteRequest,
  type AppleAndroidStartRequest,
  type AppleAndroidStartResponse,
  type AppleFormPost,
  AppleFormPostSchema,
  type AppleNonceResponse,
  type AppleSignInRequest,
  errorMessage,
  type ExternalRateLimitResponse,
  type ExternalSigninRefusedResponse,
  type Locale,
  type LoginTwoFactorRequiredResponse,
} from '@app/contracts';
import {
  appPublicUrl,
  twoFactorKeyRingFromEnv,
  type Env,
  type TwoFactorKeyRing,
} from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';
import { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import { hashInviteToken } from '../../workspace/invite-token.js';
import { type ExternalLoginRefusal, resolveExternalLogin } from '../external/external-signin.js';
import { GithubOAuthConnection } from '../github/github.connection.js';
import { type IssuedSession, SessionIssuer } from '../session/session-issuer.js';
import type { SessionClient } from '../session/session-client.js';
import type { AcceptedVersions } from '../registration-consent.repository.js';
import { REGISTRATION_CODES, RegistrationPolicy } from '../registration-policy.js';
import { TwoFactorService } from '../two-factor/two-factor.service.js';
import { type AppleIdentity, AppleIdentityTokenVerifier } from './apple-identity-token.verifier.js';
import { type AppleCodeExchange, AppleAuthClient } from './apple.client.js';
import { APPLE_PROVIDER, AppleAccountRepository } from './apple.repository.js';
import {
  decryptAppleToken,
  encryptAppleToken,
  nonceKeyFromClaim,
  sha256Hex,
} from './apple.secrets.js';

const NONCE_TTL_MS = 10 * 60 * 1000;
const MINUTE = 60_000;

/** Android (UL-525): how long a started flow waits for Apple's post, and the app for its code. */
const ANDROID_FLOW_TTL_MS = 10 * MINUTE;
const ANDROID_EXCHANGE_TTL_MS = 2 * MINUTE;
const ANDROID_STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const APPLE_AUTHORIZE_URL = 'https://appleid.apple.com/auth/authorize';
/** Android's return URL at Apple, under APP_PUBLIC_URL (the web app proxies `/api`). */
export const APPLE_ANDROID_CALLBACK_PATH = '/api/auth/apple/android-callback';
const APPLE_NAME_PART_MAX = 100;

/** The name in Apple's `user` form field (JSON, first authorization only), cut to the contract. */
export function appleFormName(user: string | undefined): AppleSignInRequest['name'] {
  if (!user) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(user);
  } catch {
    return undefined;
  }
  const name = (parsed as { name?: { firstName?: unknown; lastName?: unknown } } | null)?.name;
  const part = (value: unknown) =>
    typeof value === 'string'
      ? value.trim().slice(0, APPLE_NAME_PART_MAX).trim() || undefined
      : undefined;
  const givenName = part(name?.firstName);
  const familyName = part(name?.lastName);
  if (!givenName && !familyName) return undefined;
  return { ...(givenName ? { givenName } : {}), ...(familyName ? { familyName } : {}) };
}

/** PKCE S256 (RFC 7636): the verifier hashes to the challenge of the start request. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  const computed = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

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
  deactivated: 'auth.account_blocked',
  ...REGISTRATION_CODES,
} as const satisfies Record<ExternalLoginRefusal, ExternalSigninRefusedResponse['code']>;

export interface AppleRevocationReport {
  revoked: number;
  failed: number;
  /**
   * The user has an Apple link but no stored token (an exchange that failed while Apple was
   * unreachable, or a link from before the token was kept): nothing could be revoked here, and
   * the deletion flow should say so rather than report a clean revocation.
   */
  unrecorded: boolean;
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

/** The account closed while the sign-in ran. */
function deactivated(): HttpException {
  return apiError(401, 'auth.unauthorized', {
    message: 'The account is deactivated or no longer exists',
  });
}

/**
 * The new account's name when Apple shared none (it does so once): the local part of the address,
 * never its domain — for a relay address a random alias, for a real one what the person chose.
 */
export function appleFallbackName(email: string | null): string | null {
  const local = email?.split('@')[0]?.trim();
  if (!local) return null;
  return local;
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
    private readonly registration: RegistrationPolicy,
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
    request: Omit<AppleSignInRequest, 'consent' | 'inviteToken'> & {
      consent?: AcceptedVersions;
      inviteTokenHash?: string;
    },
    userAgent: string | undefined,
    locale: Locale,
    ip: string,
    client: SessionClient,
    options: { redirectUri?: string } = {},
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

    // The code must come from the same authorization as the token: Apple's answer names its
    // `sub`. Exchanged before any account is touched, so a refused code changes nothing.
    const exchange = await this.exchangeCode(
      identity,
      request.authorizationCode,
      options.redirectUri,
    );

    const resolution = await resolveExternalLogin(
      this.repository,
      {
        providerAccountId: identity.sub,
        login: identity.verifiedEmail ?? identity.sub,
        name: appleDisplayName(request.name) ?? appleFallbackName(identity.verifiedEmail),
        namePrefix: 'a',
        emails: () =>
          Promise.resolve(
            identity.verifiedEmail
              ? { identityEmail: identity.verifiedEmail, candidateEmails: [identity.verifiedEmail] }
              : 'no_verified_email',
          ),
      },
      locale,
      (email) => this.registration.allow({ email, inviteTokenHash: request.inviteTokenHash }),
      request.consent,
    );
    if (!resolution.ok) throw apiError(403, REFUSAL_CODES[resolution.reason]);

    // Kept before a second-factor step: the code is spent, and a later sign-in might not come.
    if (exchange.kind === 'exchanged') {
      await this.storeRefreshToken(resolution.userId, identity, exchange.refreshToken);
    }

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
   * `POST /api/auth/apple/android/start` (UL-525): a nonce and a state, the app's PKCE challenge
   * kept under the state, and Apple's authorization address for the Custom Tab.
   */
  async startAndroid(
    request: AppleAndroidStartRequest,
    ip: string,
  ): Promise<AppleAndroidStartResponse> {
    this.requireConfigured();
    const servicesId = this.verifier.servicesId();
    if (!servicesId || !this.androidDeepLink()) throw apiError(503, 'auth.external_unavailable');
    await this.consumeLimit(ip, 'apple:nonce:ip', APPLE_SIGNIN_LIMITS.noncePerIp);
    const nonce = randomBytes(32).toString('base64url');
    const state = randomBytes(32).toString('base64url');
    await this.connection.run(async (store) => {
      // The nonce outlives the state and the one-time code, which may be spent near their ends.
      await store.saveNonce(
        APPLE_PROVIDER,
        sha256Hex(nonce),
        ANDROID_FLOW_TTL_MS + ANDROID_EXCHANGE_TTL_MS,
      );
      await store.saveAppleAndroidState(
        state,
        {
          codeChallenge: request.codeChallenge,
          consent: request.consent,
          inviteTokenHash:
            request.inviteToken === undefined ? undefined : hashInviteToken(request.inviteToken),
        },
        ANDROID_FLOW_TTL_MS,
      );
    });
    const url = new URL(APPLE_AUTHORIZE_URL);
    url.search = new URLSearchParams({
      client_id: servicesId,
      redirect_uri: this.androidCallbackUrl(),
      response_type: 'code id_token',
      // Apple's only mode with the name and email scopes: a POST to the return URL.
      response_mode: 'form_post',
      scope: 'name email',
      state,
      nonce,
    }).toString();
    return { authorizeUrl: url.toString(), state };
  }

  /**
   * `POST /api/auth/apple/android-callback`: Apple's form post. Answers with the deep link to send
   * the browser to, never with an error page: the app learns the outcome from the `error` or the
   * one-time `code` (with the flow's `state`). The token and code wait in Redis for the app; they
   * are verified when the app completes, so a forged post only burns a state it cannot know.
   * Null when the Android flow is not configured.
   */
  async relayAndroid(body: unknown): Promise<string | null> {
    const deepLink = this.androidDeepLink();
    if (!deepLink) return null;
    const back = (params: Record<string, string>) =>
      `${deepLink}?${new URLSearchParams(params).toString()}`;
    // Parsed here, not by the global pipe: a malformed post still returns the person to the app.
    const parsed = AppleFormPostSchema.safeParse(body);
    if (!parsed.success) return back({ error: 'failed' });
    const form: AppleFormPost = parsed.data;
    const state = form.state && ANDROID_STATE_PATTERN.test(form.state) ? form.state : null;
    if (!state) return back({ error: 'invalid_state' });
    try {
      const flow = await this.connection.run((store) => store.takeAppleAndroidState(state));
      if (!flow) return back({ error: 'invalid_state' });
      if (form.error) {
        return back({
          error: form.error === 'user_cancelled_authorize' ? 'cancelled' : 'failed',
          state,
        });
      }
      const identityToken = form.id_token;
      const authorizationCode = form.code;
      if (
        !identityToken ||
        !authorizationCode ||
        !APPLE_AUTHORIZATION_CODE_PATTERN.test(authorizationCode)
      ) {
        return back({ error: 'failed', state });
      }
      const name = appleFormName(form.user);
      const code = randomBytes(32).toString('base64url');
      await this.connection.run((store) =>
        store.saveAppleAndroidExchange(
          sha256Hex(code),
          {
            codeChallenge: flow.codeChallenge,
            identityToken,
            authorizationCode,
            ...(name ? { name } : {}),
            consent: flow.consent,
            inviteTokenHash: flow.inviteTokenHash,
          },
          ANDROID_EXCHANGE_TTL_MS,
        ),
      );
      return back({ code, state });
    } catch (error) {
      this.logger.warn(`Apple Android relay unavailable: ${describe(error)}`);
      return back({ error: 'unavailable', state });
    }
  }

  /**
   * `POST /api/auth/apple/android/complete`: the app's verifier spends the one-time code, then
   * the kept answer signs in exactly like `POST /api/auth/apple`, its authorization code exchanged
   * with the relay's return URL.
   */
  async completeAndroid(
    request: AppleAndroidCompleteRequest,
    userAgent: string | undefined,
    locale: Locale,
    ip: string,
    client: SessionClient,
  ): Promise<IssuedSession> {
    this.requireConfigured();
    if (!this.androidDeepLink()) throw apiError(503, 'auth.external_unavailable');
    const exchange = await this.connection.run((store) =>
      store.takeAppleAndroidExchange(sha256Hex(request.code)),
    );
    if (!exchange || !pkceMatches(request.codeVerifier, exchange.codeChallenge)) {
      throw apiError(401, 'auth.external_token_invalid');
    }
    return this.signIn(
      {
        identityToken: exchange.identityToken,
        authorizationCode: exchange.authorizationCode,
        ...(exchange.name ? { name: exchange.name } : {}),
        consent: exchange.consent,
        inviteTokenHash: exchange.inviteTokenHash,
      },
      userAgent,
      locale,
      ip,
      client,
      { redirectUri: this.androidCallbackUrl() },
    );
  }

  /** The https return URL Apple posts Android's answer to (a return URL of the Services ID). */
  androidCallbackUrl(): string {
    const base = appPublicUrl({
      APP_PUBLIC_URL: this.config.get('APP_PUBLIC_URL', { infer: true }),
    });
    return `${base}${APPLE_ANDROID_CALLBACK_PATH}`;
  }

  private androidDeepLink(): string | null {
    const value: string | undefined = this.config.get('APPLE_SIGNIN_ANDROID_REDIRECT_URI', {
      infer: true,
    });
    return value ?? null;
  }

  /**
   * Revokes every Apple authorization stored for the user and forgets the tokens that Apple
   * accepted. For the account deletion (UL-566), before the user row goes: the rows cascade with
   * it. A failed call keeps its row, so the caller can report or retry it.
   */
  async revokeForUser(userId: string): Promise<AppleRevocationReport> {
    const report: AppleRevocationReport = { revoked: 0, failed: 0, unrecorded: false };
    const tokens = await this.repository.findRefreshTokens(userId);
    if (tokens.length === 0) {
      report.unrecorded = await this.repository.hasLink(userId);
      return report;
    }
    const key = this.encryptionKey();
    for (const stored of tokens) {
      let outcome: 'revoked' | 'failed';
      try {
        if (!key) throw new Error('TWO_FACTOR_ENCRYPTION_KEYS is not configured');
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

  /**
   * Exchanges the code. A code Apple refuses, or one from another authorization, fails the
   * sign-in like an invalid token. Apple being unreachable does not: the identity is proven by the
   * token, and a later sign-in stores the refresh token then.
   */
  private async exchangeCode(
    identity: AppleIdentity,
    code: string,
    flowRedirectUri: string | undefined,
  ): Promise<Extract<AppleCodeExchange, { kind: 'exchanged' | 'unavailable' }>> {
    // The return URL of the authorization, which Apple checks: Android's relay names its own,
    // the web (Sign in with Apple JS) the web one; the iOS app sends none.
    let redirectUri: string | null = null;
    if (identity.audience === this.verifier.servicesId()) {
      redirectUri = flowRedirectUri ?? this.webRedirectUri();
    }
    const exchange = await this.client.exchangeCode(code, identity.audience, redirectUri);
    if (exchange.kind === 'rejected') throw apiError(401, 'auth.external_token_invalid');
    if (exchange.kind === 'exchanged' && exchange.sub !== identity.sub) {
      throw apiError(401, 'auth.external_token_invalid');
    }
    if (exchange.kind === 'unavailable') {
      this.logger.warn(`Apple code exchange unavailable (${exchange.reason}); no token stored`);
    }
    return exchange;
  }

  private async storeRefreshToken(
    userId: string,
    identity: AppleIdentity,
    refreshToken: string,
  ): Promise<void> {
    const key = this.encryptionKey();
    if (!key) {
      this.logger.warn('Apple refresh token not stored: TWO_FACTOR_ENCRYPTION_KEYS is not set');
      return;
    }
    try {
      await this.repository.saveRefreshToken({
        userId,
        providerAccountId: identity.sub,
        clientId: identity.audience,
        tokenEncrypted: encryptAppleToken(refreshToken, key),
      });
    } catch (error) {
      this.logger.warn(`Apple refresh token not stored: ${describe(error)}`);
    }
  }

  private webRedirectUri(): string | null {
    // Optional in the env schema: the iOS-only setup has no web return URL.
    const value: string | undefined = this.config.get('APPLE_SIGNIN_WEB_REDIRECT_URI', {
      infer: true,
    });
    return value ?? null;
  }

  private encryptionKey(): TwoFactorKeyRing | null {
    return twoFactorKeyRingFromEnv({
      TWO_FACTOR_ENCRYPTION_KEY: this.config.get('TWO_FACTOR_ENCRYPTION_KEY', { infer: true }),
      TWO_FACTOR_ENCRYPTION_KEYS: this.config.get('TWO_FACTOR_ENCRYPTION_KEYS', { infer: true }),
    });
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
