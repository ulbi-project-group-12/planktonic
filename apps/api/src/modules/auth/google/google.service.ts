import { randomBytes } from 'node:crypto';
import { HttpException, Injectable } from '@nestjs/common';
import {
  errorMessage,
  type ExternalRateLimitResponse,
  type ExternalSigninRefusedResponse,
  type Locale,
  type LoginTwoFactorRequiredResponse,
} from '@app/contracts';
import { apiError } from '../../../core/errors/api-error.js';
import { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import { hashInviteToken } from '../../workspace/invite-token.js';
import { type ExternalLoginRefusal, resolveExternalLogin } from '../external/external-signin.js';
import { GithubOAuthConnection } from '../github/github.connection.js';
import { GOOGLE_PROVIDER, GoogleAccountRepository } from './google.repository.js';
import { type IssuedSession, SessionIssuer } from '../session/session-issuer.js';
import type { SessionClient } from '../session/session-client.js';
import { TwoFactorService } from '../two-factor/two-factor.service.js';
import type { AcceptedVersions } from '../registration-consent.repository.js';
import { REGISTRATION_CODES, RegistrationPolicy } from '../registration-policy.js';
import { GoogleIdTokenVerifier } from './google-id-token.verifier.js';

export { GOOGLE_PROVIDER, GoogleAccountRepository } from './google.repository.js';

const NONCE_TTL_MS = 10 * 60 * 1000;
const MINUTE = 60_000;

/** A nonce spends a Redis record, a sign-in a signature check and maybe an account. */
export const GOOGLE_SIGNIN_LIMITS = {
  noncePerIp: { limit: 30, windowMs: 15 * MINUTE },
  signinPerIp: { limit: 30, windowMs: 15 * MINUTE },
} as const;

const REFUSAL_CODES = {
  no_verified_email: 'auth.external_no_verified_email',
  // Google has no undeliverable alias; kept for the shared type.
  no_deliverable_email: 'auth.external_no_verified_email',
  email_unverified: 'auth.external_email_unverified',
  email_ambiguous: 'auth.external_email_ambiguous',
  unlinked: 'auth.external_unlinked',
  account_taken: 'auth.external_account_taken',
  deactivated: 'auth.account_blocked',
  ...REGISTRATION_CODES,
} as const satisfies Record<ExternalLoginRefusal, ExternalSigninRefusedResponse['code']>;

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
 * Sign-in with Google (UL-526) for the web and the native apps alike: the client gets an ID token
 * from Google with a nonce of ours, and this service verifies it and signs the person in through
 * the shared external-account rules (external-signin.ts). Google's `sub` is the link key; the
 * address only matches or names an account when Google says it is verified. An account with
 * two-factor authentication gets the second-factor challenge, as after a password.
 */
@Injectable()
export class GoogleSignInService {
  constructor(
    private readonly verifier: GoogleIdTokenVerifier,
    private readonly connection: GithubOAuthConnection,
    private readonly repository: GoogleAccountRepository,
    private readonly sessionIssuer: SessionIssuer,
    private readonly twoFactor: TwoFactorService,
    private readonly limiter: RateLimiter,
    private readonly registration: RegistrationPolicy,
  ) {}

  /** `POST /api/auth/google/nonce`. */
  async createNonce(ip: string): Promise<{ nonce: string; webClientId: string | null }> {
    this.requireConfigured();
    await this.consumeLimit(ip, 'google:nonce:ip', GOOGLE_SIGNIN_LIMITS.noncePerIp);
    const nonce = randomBytes(32).toString('base64url');
    await this.connection.run((store) => store.saveNonce(GOOGLE_PROVIDER, nonce, NONCE_TTL_MS));
    return { nonce, webClientId: this.verifier.webClientId() };
  }

  /**
   * `POST /api/auth/google`. Order matters: the signature first (an unsigned token spends
   * nothing), then the nonce, spent whatever happens next, so a token is good for one attempt.
   */
  async signIn(
    idToken: string,
    userAgent: string | undefined,
    locale: Locale,
    ip: string,
    client: SessionClient,
    consent?: AcceptedVersions,
    inviteToken?: string,
  ): Promise<IssuedSession> {
    this.requireConfigured();
    this.sessionIssuer.secrets();
    await this.consumeLimit(ip, 'google:signin:ip', GOOGLE_SIGNIN_LIMITS.signinPerIp);

    const identity = await this.verifier.verify(idToken);
    const nonce = identity?.nonce;
    const nonceValid =
      nonce !== undefined &&
      nonce !== null &&
      (await this.connection.run((store) => store.takeNonce(GOOGLE_PROVIDER, nonce)));
    if (!identity || !nonceValid) throw apiError(401, 'auth.external_token_invalid');

    const resolution = await resolveExternalLogin(
      this.repository,
      {
        providerAccountId: identity.sub,
        login: identity.verifiedEmail ?? identity.sub,
        name: identity.name,
        namePrefix: 'g',
        emails: () =>
          Promise.resolve(
            identity.verifiedEmail
              ? { identityEmail: identity.verifiedEmail, candidateEmails: [identity.verifiedEmail] }
              : 'no_verified_email',
          ),
      },
      locale,
      (email) =>
        this.registration.allow({
          email,
          inviteTokenHash: inviteToken === undefined ? undefined : hashInviteToken(inviteToken),
        }),
      consent,
    );
    if (!resolution.ok) throw apiError(403, REFUSAL_CODES[resolution.reason]);

    const state = await this.repository.findSignInState(resolution.userId);
    if (!state) throw deactivated();
    if (state.totpEnabled) {
      // Half-authenticated, exactly like a password login (UL-161): no session yet, only the
      // challenge ticket that the shared `/auth/login/two-factor` route completes.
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
          GOOGLE_PROVIDER,
          resolution.link,
          userAgent,
          locale,
          client,
        )
      : await this.sessionIssuer.issueIfActive(resolution.userId, userAgent, locale, client);
    if (!session) throw deactivated();
    return session;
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
