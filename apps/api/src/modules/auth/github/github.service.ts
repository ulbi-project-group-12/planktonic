import { timingSafeEqual } from 'node:crypto';
import { HttpException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  errorMessage,
  type LoginTwoFactorRequiredResponse,
  type GithubNativeRefusedResponse,
  type GithubRateLimitResponse,
  type LinkedAccount,
  type Locale,
} from '@app/contracts';
import { appPublicUrl, type Env } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';
import { MailService } from '../../../core/mail/mail.service.js';
import { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import { SettingsService } from '../../../core/settings/settings.service.js';
import type { RateLimitBucket } from '../../../core/rate-limit/rate-limit.store.js';
import { type IssuedSession, SessionIssuer } from '../session/session-issuer.js';
import { TwoFactorService } from '../two-factor/two-factor.service.js';
import type { SessionClient } from '../session/session-client.js';
import type { AcceptedVersions } from '../registration-consent.repository.js';
import { REGISTRATION_CODES, RegistrationPolicy } from '../registration-policy.js';
import {
  GithubClient,
  type GithubEmailRow,
  type GithubUser,
  GithubUpstreamError,
} from './github.client.js';
import { GithubOAuthConnection } from './github.connection.js';
import { GITHUB_PROVIDER, GithubOAuthRepository } from './github.repository.js';
import {
  type ExternalLoginLink,
  type ExternalLoginRefusal,
  resolveExternalLogin,
} from '../external/external-signin.js';
import {
  clearOauthNonceCookie,
  generateCodeVerifier,
  generateNonce,
  generateState,
  generateTicket,
  oauthNonceCookieValue,
  parseOauthNonceCookie,
  s256Challenge,
} from './github.secrets.js';

const STATE_TTL_MS = 10 * 60 * 1000;
/** The web app must spend a ticket at once: it only has to survive the redirect. */
const TICKET_TTL_MS = 120 * 1000;

/** Where a login flow lands in the web app; the page reads the fragment after hydration. */
const LOGIN_DONE_PATH = '/login/github';

/**
 * The login landing page with the flow's validated return address in the query, once the state
 * proved this browser: if the GitHub sign-in fails there, "back to sign in" keeps the invitation.
 * (The invite path is already in the access log of the invite page itself; the ticket and error
 * stay in the fragment.)
 */
function loginDonePath(next: string | null): string {
  return next ? `${LOGIN_DONE_PATH}?next=${encodeURIComponent(next)}` : LOGIN_DONE_PATH;
}
/** Where a linking flow lands; the settings screen reads the fragment. */
const LINK_DONE_PATH = '/settings/linked-accounts';
/** State is generated as 32 random bytes in unpadded base64url; reject anything else before key/cookie use. */
const OAUTH_STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

// Flow abuse tuning lives in the `rate_limits.github_oauth` system setting (UL-545): a start
// spends a Redis record and a GitHub redirect, a completion spends the upstream exchange, so both
// are bounded per client IP.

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

/** The contract's 429: the JSON routes answer it as-is, the redirect routes convert it. */
function tooManyRequests(retryAfterMs: number): HttpException {
  const code = 'auth.too_many_github_requests';
  const body: GithubRateLimitResponse = {
    statusCode: 429,
    code,
    message: errorMessage(code),
    retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
  };
  return new HttpException(body, 429);
}

type LoginLink = ExternalLoginLink;

/** The GitHub error code of each shared refusal (the codes the web fragment already knows). */
const GITHUB_REFUSAL_CODES = {
  deactivated: 'auth.account_blocked',
  no_verified_email: 'auth.github_no_verified_email',
  no_deliverable_email: 'auth.github_no_deliverable_email',
  email_unverified: 'auth.github_email_unverified',
  email_ambiguous: 'auth.github_email_ambiguous',
  unlinked: 'auth.github_unlinked',
  account_taken: 'auth.github_account_taken',
  ...REGISTRATION_CODES,
} as const satisfies Record<ExternalLoginRefusal, GithubLoginRefusal>;

/** Why a GitHub identity cannot sign in here (`auth.account_blocked`: a deactivated account). */
type GithubLoginRefusal = GithubNativeRefusedResponse['code'];

type LoginResolution =
  { ok: true; userId: string; link: LoginLink | null } | { ok: false; code: GithubLoginRefusal };

/** Constant-time comparison of two short ASCII secrets (the challenge and the verifier's hash). */
function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** A flow start: the GitHub authorization address and the browser-binding cookie to set. */
export interface FlowStart {
  authorizeUrl: string;
  nonceCookie: string;
}

/** Every callback answer is a redirect; `cookies` always clears the nonce cookie. */
export interface CallbackResult {
  redirectUrl: string;
  cookies: string[];
}

export interface CompletedLogin {
  accessToken: string;
  refreshToken: string;
  sessionId: string;
  next?: string;
  /** Internal: which flow's nonce cookie the completion clears. Not part of the response body. */
  cookieState: string;
}

/**
 * The GitHub sign-in flow (UL-160). Two defenses, against two different attacks:
 * - the random `state` plus the browser-binding nonce cookie stop login CSRF — a flow one
 *   person starts cannot end in another person's browser, because that browser's cookie does
 *   not match the state record;
 * - PKCE (S256) stops code interception — a stolen `code` cannot be exchanged without the
 *   verifier, which never leaves the server.
 * Neither covers the other's attack, so both are required.
 *
 * The callback never starts the session itself: it resolves the identity, stores a one-time
 * ticket and redirects to the web app with the ticket in the URL fragment (invisible to access
 * logs). The web app spends the ticket in `completeLogin`, which is where the ordinary UL-141
 * session begins.
 */
@Injectable()
export class GithubOAuthService {
  constructor(
    private readonly client: GithubClient,
    private readonly connection: GithubOAuthConnection,
    private readonly repository: GithubOAuthRepository,
    private readonly sessionIssuer: SessionIssuer,
    private readonly config: ConfigService<Env, true>,
    private readonly limiter: RateLimiter,
    private readonly mail: MailService,
    private readonly settings: SettingsService,
    private readonly twoFactor: TwoFactorService,
    private readonly registration: RegistrationPolicy,
  ) {}

  /**
   * GitHub proves who the person is, never how: its OAuth answer carries no amr/acr, and the
   * `two_factor_authentication` flag of `/user` only says 2FA is enabled there, not that it was
   * used (NIST SP 800-63C-4). So an account with this app's TOTP gets the same second-factor
   * challenge as after a password, Google or Apple: a 401 with the ticket that the shared
   * `/auth/login/two-factor` route completes, and no session before it. `nextPath` travels with
   * the challenge, so the web still lands where the flow started.
   */
  private async requireNoSecondFactorDue(userId: string, nextPath: string | null): Promise<void> {
    const state = await this.repository.findSignInState(userId);
    if (!state) {
      throw apiError(401, 'auth.unauthorized', {
        message: 'The account is deactivated or no longer exists',
      });
    }
    if (!state.totpEnabled) return;
    const twoFactorTicket = await this.twoFactor.createExternalLoginChallenge(userId, nextPath);
    const body: LoginTwoFactorRequiredResponse = {
      statusCode: 401,
      code: 'auth.two_factor_required',
      message: 'Two-factor authentication required',
      error: 'Unauthorized',
      twoFactorTicket,
    };
    throw new HttpException(body, 401);
  }

  /** Throws the contract-shaped 429 when the client is over the given limit. */
  private async consumeLimit(
    ip: string,
    scope: string,
    rules: readonly { limit: number; windowMs: number }[],
  ): Promise<void> {
    const decision = await this.limiter.consume(buckets(scope, ip, rules));
    if (!decision.allowed) throw tooManyRequests(decision.retryAfterMs);
  }

  /** `GET /api/auth/github`: the start of a sign-in flow, or null when OAuth is not configured. */
  async startLogin(
    next: string | null,
    locale: Locale,
    ip: string,
    consent?: AcceptedVersions,
    inviteTokenHash?: string,
  ): Promise<FlowStart | null> {
    if (!this.client.isConfigured()) return null;
    await this.consumeLimit(
      ip,
      'github:start:ip',
      this.settings.get('rate_limits.github_oauth').startPerIp,
    );
    return this.prepareFlow('login', next, null, locale, consent, inviteTokenHash);
  }

  /** `POST /api/auth/github/link`: a signed-in user starts linking; null when not configured. */
  async startLink(userId: string, locale: Locale, ip: string): Promise<FlowStart | null> {
    if (!this.client.isConfigured()) return null;
    await this.consumeLimit(
      ip,
      'github:start:ip',
      this.settings.get('rate_limits.github_oauth').startPerIp,
    );
    return this.prepareFlow('link', null, userId, locale);
  }

  /**
   * `GET /api/auth/github/callback`. Whatever happens, the answer is a redirect: the browser is
   * mid-navigation from GitHub, and a JSON error here would be a dead end. Failures go to the
   * flow's landing page with the error code in the fragment, where the web app can explain.
   */
  async handleCallback(
    params: { code?: string; state?: string; error?: string },
    nonceCookie: string | undefined,
  ): Promise<CallbackResult> {
    const secure = this.secure();
    // `state` is attacker-controlled input until it matches a server-side record. It is also
    // the suffix of the nonce cookie's name, so malformed values are refused before they can
    // become a Redis key or a Set-Cookie fragment.
    const state =
      params.state !== undefined && OAUTH_STATE_PATTERN.test(params.state)
        ? params.state
        : undefined;
    // A successful callback keeps the flow's cookie: the completion of the ticket still needs
    // the browser binding. A terminal failure clears it only after this browser proved ownership
    // of the state with the matching nonce; a repeated callback or a foreign browser must never
    // delete the cookie a live ticket still needs.
    const clear = state ? [clearOauthNonceCookie(state, secure)] : [];
    const failure = (path: string, code: string, clearNonce = false): CallbackResult => ({
      redirectUrl: `${this.appUrl()}${path}#error=${code}`,
      cookies: clearNonce ? clear : [],
    });

    // A declined or failed authorization comes back with `error` instead of `code`. The state is
    // still consumed when present — the flow is over either way. A login denial returns quietly
    // (and a legitimate one, where the nonce matches, keeps the validated return address, so an
    // invited guest who declines GitHub still lands on the invitation after a password sign-in).
    // A link denial lands on the settings screen with a fragment it can explain.
    if (params.error !== undefined) {
      const record = state ? await this.takeState(state) : null;
      if (!record) {
        return { redirectUrl: `${this.appUrl()}/login`, cookies: [] };
      }
      const cookies = record.nonce === nonceCookie ? clear : [];
      if (record.mode === 'link') {
        return {
          redirectUrl: `${this.appUrl()}${LINK_DONE_PATH}#error=auth.github_cancelled`,
          cookies,
        };
      }
      const continuation =
        record.nonce === nonceCookie && record.next
          ? `?next=${encodeURIComponent(record.next)}`
          : '';
      return { redirectUrl: `${this.appUrl()}/login${continuation}`, cookies };
    }

    if (!this.client.isConfigured()) return failure(LOGIN_DONE_PATH, 'auth.github_unavailable');
    if (!params.code || !state) return failure(LOGIN_DONE_PATH, 'auth.github_state_invalid');

    const record = await this.takeState(state);
    // A state that is unknown, spent or expired proves nothing about this browser: refuse.
    // A state whose nonce is not the browser's cookie is one started in *another* browser —
    // the login-CSRF case — and is refused with the same code (the tests of the ticket).
    if (!record || record.nonce !== nonceCookie) {
      return failure(LOGIN_DONE_PATH, 'auth.github_state_invalid');
    }
    const donePath = record.mode === 'link' ? LINK_DONE_PATH : loginDonePath(record.next);

    let token: string;
    let ghUser: { id: number; login: string; name: string | null };
    try {
      token = await this.client.exchangeCode(params.code, record.verifier);
      ghUser = await this.client.fetchUser(token);
    } catch (error) {
      if (error instanceof GithubUpstreamError)
        return failure(donePath, 'auth.github_upstream', true);
      throw error;
    }

    // The finish can still fail after the identity resolved — a dead Redis cannot save the
    // ticket. The browser is mid-navigation, so even that is a redirect, never a JSON error;
    // the 503 shape is what the connection throws (anything else is a genuine bug and rethrown).
    const finishOrUnavailable = async (
      finish: () => Promise<CallbackResult>,
    ): Promise<CallbackResult> => {
      try {
        return await finish();
      } catch (error) {
        if (error instanceof HttpException && error.getStatus() === 503) {
          return failure(donePath, 'auth.github_unavailable', true);
        }
        throw error;
      }
    };

    if (record.mode === 'login') {
      let resolution: LoginResolution;
      try {
        resolution = await this.resolveLogin(token, ghUser, record.locale, record);
      } catch (error) {
        if (error instanceof GithubUpstreamError) {
          return failure(donePath, 'auth.github_upstream', true);
        }
        if (error instanceof HttpException && error.getStatus() === 503) {
          return failure(donePath, 'auth.github_unavailable', true);
        }
        throw error;
      }
      if (!resolution.ok) return failure(donePath, resolution.code, true);
      const { userId, link } = resolution;
      return finishOrUnavailable(() =>
        this.signinRedirect(userId, record.next, state, record.nonce, link),
      );
    }

    let emails: GithubEmailRow[];
    try {
      emails = await this.client.fetchEmails(token);
    } catch (error) {
      if (error instanceof GithubUpstreamError)
        return failure(donePath, 'auth.github_upstream', true);
      throw error;
    }

    const linkEmail = chooseLinkEmail(emails);
    if (!linkEmail) return failure(donePath, 'auth.github_no_verified_email', true);

    return finishOrUnavailable(async () => {
      // A link flow always names its user at the start; a record without one is not a real one.
      if (!record.userId) return failure(donePath, 'auth.github_state_invalid', true);
      return this.finishLink(
        record.userId,
        String(ghUser.id),
        ghUser.login,
        linkEmail,
        state,
        record.nonce,
      );
    });
  }

  /**
   * `POST /api/auth/github/native/start` (UL-495): stores the app's S256 challenge under a fresh
   * state and returns GitHub's authorization address for the native redirect. Null when the
   * native flow is not configured.
   */
  async startNativeLogin(
    codeChallenge: string,
    locale: Locale,
    ip: string,
    consent?: AcceptedVersions,
    inviteTokenHash?: string,
  ): Promise<{ authorizeUrl: string; state: string; redirectUri: string } | null> {
    const redirectUri = this.client.nativeRedirectUri();
    if (!this.client.isNativeConfigured() || !redirectUri) return null;
    await this.consumeLimit(
      ip,
      'github:start:ip',
      this.settings.get('rate_limits.github_oauth').startPerIp,
    );
    const state = generateState();
    await this.connection.run((store) =>
      store.saveNativeState(
        state,
        { challenge: codeChallenge, locale, consent, inviteTokenHash },
        STATE_TTL_MS,
      ),
    );
    return {
      authorizeUrl: this.client.authorizeUrl(state, codeChallenge, 'native'),
      state,
      redirectUri,
    };
  }

  /**
   * `POST /api/auth/github/native/link/start` (UL-776): the signed-in user's linking flow.
   * Same native redirect and PKCE binding as a sign-in, plus the account picker: linking the
   * GitHub account someone happens to be signed into would be a silent mistake here.
   */
  async startNativeLink(
    userId: string,
    codeChallenge: string,
    ip: string,
  ): Promise<{ authorizeUrl: string; state: string; redirectUri: string } | null> {
    const redirectUri = this.client.nativeRedirectUri();
    if (!this.client.isNativeConfigured() || !redirectUri) return null;
    await this.consumeLimit(
      ip,
      'github:start:ip',
      this.settings.get('rate_limits.github_oauth').startPerIp,
    );
    const snapshot = await this.repository.findLinkSnapshot(userId);
    const state = generateState();
    await this.connection.run((store) =>
      store.saveNativeLinkState(
        state,
        { challenge: codeChallenge, userId, snapshot },
        STATE_TTL_MS,
      ),
    );
    return {
      authorizeUrl: this.client.authorizeUrl(state, codeChallenge, 'native', {
        prompt: 'select_account',
      }),
      state,
      redirectUri,
    };
  }

  /**
   * `POST /api/auth/github/native/complete` (UL-495): the app hands over GitHub's `code` with the
   * `state` it came with and its PKCE verifier. The state is spent first, whatever happens next:
   * one code, one attempt. A verifier that does not hash to the stored challenge is refused here,
   * before the code reaches GitHub — that is the defense against a code injected into the app
   * (another app's flow, another device's state): its challenge was made from another verifier.
   * GitHub checks the same pair again on the exchange. The identity is resolved exactly as in the
   * browser flow, and the session goes to the native client with its refresh token in the body.
   */
  async completeNativeLogin(
    input: { code: string; state: string; codeVerifier: string },
    userAgent: string | undefined,
    ip: string,
    sessionClient: SessionClient,
  ): Promise<IssuedSession> {
    await this.consumeLimit(
      ip,
      'github:complete:ip',
      this.settings.get('rate_limits.github_oauth').completePerIp,
    );
    if (!this.client.isNativeConfigured()) {
      throw apiError(503, 'auth.github_unavailable');
    }
    const record = await this.connection.run((store) => store.takeNativeState(input.state));
    if (!record || !sameSecret(s256Challenge(input.codeVerifier), record.challenge)) {
      throw apiError(400, 'auth.github_state_invalid');
    }

    let resolution: LoginResolution;
    try {
      const token = await this.client.exchangeCode(input.code, input.codeVerifier, 'native');
      const ghUser = await this.client.fetchUser(token);
      resolution = await this.resolveLogin(token, ghUser, record.locale, record);
    } catch (error) {
      if (error instanceof GithubUpstreamError) throw apiError(502, 'auth.github_upstream');
      throw error;
    }
    if (!resolution.ok) throw apiError(403, resolution.code);
    await this.requireNoSecondFactorDue(resolution.userId, null);

    const session = resolution.link
      ? await this.sessionIssuer.issueForExternalAccount(
          resolution.userId,
          GITHUB_PROVIDER,
          resolution.link,
          userAgent,
          record.locale,
          sessionClient,
        )
      : await this.sessionIssuer.issueIfActive(
          resolution.userId,
          userAgent,
          record.locale,
          sessionClient,
        );
    if (!session) {
      throw apiError(401, 'auth.unauthorized', {
        message: 'The account is deactivated or no longer exists',
      });
    }
    return session;
  }

  /**
   * `POST /api/auth/github/native/link/complete` (UL-776): spends the linking state exactly like
   * a native sign-in spends its own — once, before GitHub sees the code — then writes the same
   * deliberate link as the web settings confirmation. There is no intermediate ticket here: the
   * authenticated caller and the stored user id are the confirmation. The link snapshot stored at
   * the start keeps this automatic finish from undoing a link change the user made meanwhile.
   */
  async completeNativeLink(
    input: { code: string; state: string; codeVerifier: string },
    userId: string,
    ip: string,
  ): Promise<LinkedAccount> {
    await this.consumeLimit(
      ip,
      'github:complete:ip',
      this.settings.get('rate_limits.github_oauth').completePerIp,
    );
    if (!this.client.isNativeConfigured()) {
      throw apiError(503, 'auth.github_unavailable');
    }
    const record = await this.connection.run((store) => store.takeNativeLinkState(input.state));
    if (
      record?.userId !== userId ||
      !sameSecret(s256Challenge(input.codeVerifier), record.challenge)
    ) {
      throw apiError(400, 'auth.github_state_invalid');
    }

    let token: string;
    let ghUser: GithubUser;
    let emails: GithubEmailRow[];
    try {
      token = await this.client.exchangeCode(input.code, input.codeVerifier, 'native');
      ghUser = await this.client.fetchUser(token);
      emails = await this.client.fetchEmails(token);
    } catch (error) {
      if (error instanceof GithubUpstreamError) throw apiError(502, 'auth.github_upstream');
      throw error;
    }

    const linkEmail = chooseLinkEmail(emails);
    if (!linkEmail) throw apiError(403, 'auth.github_no_verified_email');

    const result = await this.repository.upsertLink(
      userId,
      String(ghUser.id),
      ghUser.login,
      linkEmail,
      record.snapshot,
    );
    if (result.outcome === 'inactive') {
      throw apiError(401, 'auth.unauthorized', {
        message: 'The account is deactivated or no longer exists',
      });
    }
    if (result.outcome === 'changed') {
      throw apiError(400, 'auth.github_state_invalid');
    }
    if (result.outcome === 'taken') {
      throw apiError(409, 'auth.github_account_taken', {
        message: 'This GitHub account is already linked to another user',
      });
    }
    return toLinkedAccount(result.row);
  }

  /**
   * `POST /api/auth/github/complete`: spends the sign-in ticket. This is a JSON route, so its
   * failures are ordinary error responses, not redirects.
   */
  async completeLogin(
    ticket: string,
    cookieHeader: string | undefined,
    userAgent: string | undefined,
    locale: Locale,
    ip: string,
  ): Promise<CompletedLogin> {
    await this.consumeLimit(
      ip,
      'github:complete:ip',
      this.settings.get('rate_limits.github_oauth').completePerIp,
    );
    const data = await this.connection.run((store) => store.takeSigninTicket(ticket));
    // The ticket alone must not sign a browser in: the landing page spends it automatically,
    // so a ticket link carried into another browser would be a login CSRF — the victim would
    // land in the attacker's session. The flow's nonce cookie is the proof this is the browser
    // that finished the GitHub authorization; without a match the ticket burns unused.
    if (!data || parseOauthNonceCookie(cookieHeader, data.state) !== data.nonce) {
      throw apiError(400, 'auth.github_ticket_invalid', {
        message: 'The sign-in ticket is unknown, spent or expired',
      });
    }
    // The callback checked the owner when it issued the ticket, but tickets live up to two
    // minutes: revalidate before creating the row, so deactivation in between cannot even
    // produce a useless session. A missing account fails closed with the same answer.
    if (!(await this.repository.findActiveUserById(data.userId))) {
      throw apiError(401, 'auth.unauthorized', {
        message: 'The account is deactivated or no longer exists',
      });
    }
    // The ticket is spent and bound to this browser; an account with TOTP stops here at the
    // second factor instead of a session (see requireNoSecondFactorDue).
    await this.requireNoSecondFactorDue(data.userId, data.next);
    const session =
      data.providerAccountId && data.linkId
        ? await this.sessionIssuer.issueForExternalAccount(
            data.userId,
            GITHUB_PROVIDER,
            { id: data.linkId, providerAccountId: data.providerAccountId },
            userAgent,
            locale,
          )
        : await this.sessionIssuer.issueIfActive(data.userId, userAgent, locale);
    // A ticket that named a concrete GitHub link dies with that link: unlinking or replacing it
    // after the callback must not leave a two-minute window in which the revoked identity can
    // still create a session. The conditional insert above is atomic with the link lookup.
    if (!session) {
      throw apiError(401, 'auth.unauthorized', {
        message: 'The account is deactivated or no longer exists',
      });
    }
    return { ...session, next: data.next ?? undefined, cookieState: data.state };
  }

  /**
   * `POST /api/auth/github/link/complete`: the settings UI confirms the linking. The ticket
   * names the account it was issued to, so a ticket leaking into another person's browser is
   * useless there — the anti-CSRF confirmation of the link flow.
   */
  async completeLink(
    ticket: string,
    userId: string,
    cookieHeader: string | undefined,
    ip: string,
  ): Promise<{ account: LinkedAccount; cookieState: string }> {
    await this.consumeLimit(
      ip,
      'github:complete:ip',
      this.settings.get('rate_limits.github_oauth').completePerIp,
    );
    const data = await this.connection.run((store) => store.takeLinkTicket(ticket));
    // `data?.userId !== userId` is true when the ticket is gone too: the userId is never empty.
    if (data?.userId !== userId || parseOauthNonceCookie(cookieHeader, data.state) !== data.nonce) {
      throw apiError(400, 'auth.github_ticket_invalid', {
        message: 'The link ticket is unknown, spent or expired',
      });
    }
    const result = await this.repository.upsertLink(
      userId,
      data.providerAccountId,
      data.login,
      data.email,
    );
    if (result.outcome === 'inactive') {
      throw apiError(401, 'auth.unauthorized', {
        message: 'The account is deactivated or no longer exists',
      });
    }
    if (result.outcome === 'taken') {
      throw apiError(409, 'auth.github_account_taken', {
        message: 'This GitHub account is already linked to another user',
      });
    }
    return { account: toLinkedAccount(result.row), cookieState: data.state };
  }

  /** `GET /api/auth/linked-accounts`. */
  async listLinked(userId: string): Promise<LinkedAccount[]> {
    const rows = await this.repository.listLinks(userId);
    return rows.map(toLinkedAccount);
  }

  /**
   * `DELETE /api/auth/linked-accounts/github`. With configured mail, unlinking does not lock
   * the user out: GitHub-created accounts use only verified deliverable addresses (noreply-only
   * identities are refused), and such an address has the email-link sign-in (UL-458) even when
   * the account has no password. Without real delivery (mail disabled, or the development `log`
   * transport that sends nothing) an account without a password would have no way back in, so the
   * unlink is refused (409) until a password is set.
   *
   * Sessions created through GitHub stay alive after the unlink: sessions do not record how they
   * were created, so they cannot be told apart from others. The settings' session list revokes them.
   */
  async unlinkGithub(userId: string): Promise<void> {
    const outcome = await this.repository.deleteLink(userId, {
      mailSignInAvailable: this.mail.delivers,
    });
    if (outcome === 'not-linked') {
      throw apiError(404, 'auth.account_not_linked', { message: 'No GitHub account is linked' });
    }
    if (outcome === 'locked-out') {
      throw apiError(409, 'auth.github_unlink_locked_out', {
        message: 'GitHub is the only way to sign in to this account',
      });
    }
  }

  private async prepareFlow(
    mode: 'login' | 'link',
    next: string | null,
    userId: string | null,
    locale: Locale,
    consent?: AcceptedVersions,
    inviteTokenHash?: string,
  ): Promise<FlowStart> {
    const state = generateState();
    const nonce = generateNonce();
    const verifier = generateCodeVerifier();
    await this.connection.run((store) =>
      store.saveState(
        state,
        { verifier, nonce, next, mode, userId, locale, consent, inviteTokenHash },
        STATE_TTL_MS,
      ),
    );
    return {
      authorizeUrl: this.client.authorizeUrl(state, s256Challenge(verifier)),
      nonceCookie: oauthNonceCookieValue(nonce, state, this.secure()),
    };
  }

  /**
   * GitHub's side of the shared identity matrix (external-signin.ts): the profile, and the
   * addresses only when no link exists. Both the browser callback and the native completion end
   * here, so they cannot disagree about who a GitHub account is. GitHub failures throw
   * GithubUpstreamError; refusals are values.
   */
  private async resolveLogin(
    token: string,
    ghUser: GithubUser,
    locale: Locale,
    { consent, inviteTokenHash }: { consent?: AcceptedVersions; inviteTokenHash?: string },
  ): Promise<LoginResolution> {
    const resolution = await resolveExternalLogin(
      this.repository,
      {
        providerAccountId: String(ghUser.id),
        login: ghUser.login,
        name: ghUser.name,
        namePrefix: 'gh',
        emails: async () => {
          const emails = await this.client.fetchEmails(token);
          // The primary address must be verified: it is what GitHub itself vouches for first.
          const primary = emails.find((row) => row.primary);
          if (!primary?.verified) return 'no_verified_email';
          // A sign-in may create an account or match one, so it needs real mailboxes. GitHub's
          // privacy setting replaces the primary with an undeliverable `users.noreply.github.com`
          // alias: such an address proves the GitHub account but cannot receive the email-link
          // sign-in this product relies on. Every verified deliverable address is a candidate for
          // matching a local account; the primary one (else the first other) names a new account.
          const deliverable = emails.filter(
            (row) => row.verified && !isGithubNoreplyEmail(row.email),
          );
          const identityEmail = deliverable.find((row) => row.primary) ?? deliverable[0];
          if (!identityEmail) return 'no_deliverable_email';
          return {
            identityEmail: identityEmail.email,
            candidateEmails: deliverable.map((row) => row.email),
          };
        },
      },
      locale,
      (email) => this.registration.allow({ email, inviteTokenHash }),
      consent,
    );
    return resolution.ok
      ? resolution
      : { ok: false, code: GITHUB_REFUSAL_CODES[resolution.reason] };
  }

  /** The end of a linking callback: never links directly, only issues the confirmation ticket. */
  private async finishLink(
    userId: string,
    providerAccountId: string,
    providerLogin: string,
    email: string,
    state: string,
    nonce: string,
  ): Promise<CallbackResult> {
    const existing = await this.repository.findLink(providerAccountId);
    if (existing && existing.userId !== userId) {
      return {
        redirectUrl: `${this.appUrl()}${LINK_DONE_PATH}#error=auth.github_account_taken`,
        cookies: [clearOauthNonceCookie(state, this.secure())],
      };
    }
    const ticket = generateTicket();
    await this.connection.run((store) =>
      store.saveLinkTicket(
        ticket,
        { userId, providerAccountId, login: providerLogin, email, state, nonce },
        TICKET_TTL_MS,
      ),
    );
    // The login rides in the fragment so the settings screen can ask "link @octocat?": the
    // confirmation is only worth anything when the person can see what is being linked. It is
    // display-only — the ticket's server-side record decides what actually links. The flow's
    // cookie stays, with a fresh lifetime: the confirmation checks the browser binding like the
    // sign-in does, and the person may take a while on the confirmation dialog.
    return {
      redirectUrl: `${this.appUrl()}${LINK_DONE_PATH}#ticket=${ticket}&login=${encodeURIComponent(providerLogin)}`,
      cookies: [this.refreshedNonceCookie(state, nonce)],
    };
  }

  /**
   * `link` is the exact link row that authorized the sign-in (null for a verified-email basis
   * that deliberately left another link in place). The ticket names the row itself, not only the
   * GitHub id: an unlink followed by a deliberate re-link creates a new row, and a ticket issued
   * before the unlink must not come back to life through it.
   */
  private async signinRedirect(
    userId: string,
    next: string | null,
    state: string,
    nonce: string,
    link: { id: string; providerAccountId: string } | null,
  ): Promise<CallbackResult> {
    const ticket = generateTicket();
    await this.connection.run((store) =>
      store.saveSigninTicket(
        ticket,
        {
          userId,
          providerAccountId: link?.providerAccountId ?? null,
          linkId: link?.id ?? null,
          next,
          state,
          nonce,
        },
        TICKET_TTL_MS,
      ),
    );
    return {
      redirectUrl: `${this.appUrl()}${loginDonePath(next)}#ticket=${ticket}`,
      cookies: [this.refreshedNonceCookie(state, nonce)],
    };
  }

  /**
   * The flow's nonce cookie, set again with a fresh lifetime when a ticket is issued. The cookie
   * was set at the start (ten minutes) and the ticket lives two minutes from the callback, so a
   * callback late in the flow would otherwise leave a ticket whose cookie expires first — the
   * completion would burn it. Only a callback that proved the nonce reaches this point.
   */
  private refreshedNonceCookie(state: string, nonce: string): string {
    return oauthNonceCookieValue(nonce, state, this.secure());
  }

  /**
   * Reads the state record, treating a dead Redis as an absent one: the callback must answer a
   * redirect even then, and `auth.github_unavailable`… — no: an absent state is indistinguishable
   * from a forged one, so both are `auth.github_state_invalid`. The flow is simply retried.
   */
  private async takeState(state: string) {
    try {
      return await this.connection.run((store) => store.takeState(state));
    } catch {
      return null;
    }
  }

  private appUrl(): string {
    const APP_PUBLIC_URL = this.config.get('APP_PUBLIC_URL', { infer: true });
    return appPublicUrl({ APP_PUBLIC_URL });
  }

  private secure(): boolean {
    return process.env.NODE_ENV === 'production';
  }
}

function toLinkedAccount(row: {
  providerLogin: string;
  email: string | null;
  createdAt: Date;
}): LinkedAccount {
  return {
    provider: 'github',
    login: row.providerLogin,
    email: row.email,
    linkedAt: row.createdAt.toISOString(),
  };
}

/**
 * The address a deliberate link is labelled with, shared by the web callback and native linking.
 * The primary address must be verified: it is what GitHub itself vouches for first. The address
 * never becomes a local identity, so an undeliverable noreply primary (GitHub's privacy setting)
 * is acceptable — but a verified deliverable address is preferred when the account has one.
 */
function chooseLinkEmail(emails: GithubEmailRow[]): string | null {
  const primary = emails.find((row) => row.primary);
  if (!primary?.verified) return null;
  const deliverable = emails.find((row) => row.verified && !isGithubNoreplyEmail(row.email));
  return (deliverable ?? primary).email;
}

/** GitHub's privacy alias domain: verified by GitHub, but undeliverable as a mailbox. */
function isGithubNoreplyEmail(email: string): boolean {
  return email.toLowerCase().endsWith('@users.noreply.github.com');
}

export { deriveName } from '../external/external-signin.js';
