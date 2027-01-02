import { z } from 'zod';
import { HttpErrorResponse, ValidationErrorResponse } from '../errors.js';
import { RegistrationConsentSchema } from '../legal.js';
import { NativeTokenPairSchema, TokenPairSchema } from './refresh.js';
import { REGISTRATION_REFUSAL_CODES, RegistrationInviteTokenSchema } from './registration.js';

/**
 * Sign-in with GitHub (UL-160). The browser flow is a chain of redirects, so it carries no
 * request bodies: `GET /api/auth/github` starts it (a `next` query names the in-app return
 * address), GitHub calls back on `GET /api/auth/github/callback`, and the api redirects to the
 * web app with the outcome in the URL fragment — `#ticket=…` on success, `#error=…` on failure.
 * The fragment never reaches a server or an access log. The one-time ticket is then spent here,
 * in `POST /api/auth/github/complete`, which starts the ordinary device session of UL-141.
 */

/** The sign-in or link ticket: 32 random bytes as unpadded base64url. */
export const GITHUB_OAUTH_TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * The error codes a `#error=…` fragment of the login or linking landing page can carry. The flow's GET routes
 * answer redirects only, so their failures reach the web app this way instead of a JSON body.
 * `auth.account_blocked` stands for a sign-in into a deactivated account.
 */
export const GITHUB_OAUTH_ERROR_CODES = [
  'auth.github_unavailable',
  'auth.github_state_invalid',
  'auth.github_upstream',
  'auth.github_no_verified_email',
  'auth.github_no_deliverable_email',
  'auth.github_cancelled',
  'auth.github_email_unverified',
  'auth.github_unlinked',
  'auth.github_account_taken',
  'auth.github_email_ambiguous',
  'auth.too_many_github_requests',
  'auth.unauthorized',
  'auth.account_blocked',
  ...REGISTRATION_REFUSAL_CODES,
] as const;

export const GithubOAuthErrorCodeSchema = z.enum(GITHUB_OAUTH_ERROR_CODES);

export type GithubOAuthErrorCode = z.infer<typeof GithubOAuthErrorCodeSchema>;

/** `POST /api/auth/github/complete`: spends the one-time ticket of the redirect fragment. */
export const GithubCompleteRequestSchema = z.strictObject({
  ticket: z.string().regex(GITHUB_OAUTH_TICKET_PATTERN).meta({
    description: 'The one-time ticket from the `#ticket=…` fragment after the GitHub redirect.',
    writeOnly: true,
  }),
});

export type GithubCompleteRequest = z.infer<typeof GithubCompleteRequestSchema>;

/** The session of a password login, plus the return address stored with the flow's state. */
export const GithubCompleteResponseSchema = TokenPairSchema;

export type GithubCompleteResponse = z.infer<typeof GithubCompleteResponseSchema>;

/**
 * `POST /api/auth/github/link` (a signed-in user starts linking): the GitHub authorization
 * address the browser is sent to. The flow then confirms in the settings UI — the callback
 * alone never links, so a flow one person starts cannot attach a GitHub account to another
 * person's account.
 */
export const GithubLinkStartResponseSchema = z.object({
  authorizeUrl: z.url().meta({
    description: 'The `github.com/login/oauth/authorize` address to navigate the browser to.',
  }),
});

export type GithubLinkStartResponse = z.infer<typeof GithubLinkStartResponseSchema>;

/** `POST /api/auth/github/link/complete`: the settings UI confirms the linking. */
export const GithubLinkCompleteRequestSchema = z.strictObject({
  ticket: z.string().regex(GITHUB_OAUTH_TICKET_PATTERN).meta({
    description: 'The one-time link ticket from the `#ticket=…` fragment of the settings redirect.',
    writeOnly: true,
  }),
});

export type GithubLinkCompleteRequest = z.infer<typeof GithubLinkCompleteRequestSchema>;

/** One external account linked to the user, as the settings screen shows it. */
export const LinkedAccountSchema = z.object({
  provider: z.literal('github'),
  login: z.string().min(1).meta({
    description: 'The GitHub username, for display.',
    example: 'octocat',
  }),
  email: z.string().nullable().meta({
    description: 'The primary verified address the account was linked with; null when unknown.',
  }),
  linkedAt: z.iso.datetime().meta({ description: 'When the link was created, UTC.' }),
});

export type LinkedAccount = z.infer<typeof LinkedAccountSchema>;

/** `GET /api/auth/linked-accounts`: every external account of the caller. */
export const LinkedAccountsResponseSchema = z.array(LinkedAccountSchema);

export type LinkedAccountsResponse = z.infer<typeof LinkedAccountsResponseSchema>;

/** `DELETE /api/auth/linked-accounts/github` when the link is removed. */
export const GithubUnlinkResponseSchema = z.looseObject({});

export type GithubUnlinkResponse = z.infer<typeof GithubUnlinkResponseSchema>;

/**
 * `400` of either ticket-spending route when the ticket is unknown, spent or expired — one
 * answer for all three, plus a ticket of a link flow presented to another account.
 */
export const GithubTicketInvalidResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(400),
  code: z.literal('auth.github_ticket_invalid'),
});

export type GithubTicketInvalidResponse = z.infer<typeof GithubTicketInvalidResponseSchema>;

/**
 * Every `400` of the ticket-spending routes: a well-formed ticket that is unknown, spent or
 * expired is `auth.github_ticket_invalid`; a body that fails the request contract (a ticket of
 * the wrong shape included) is rejected earlier by the global validation as `validation.failed`.
 */
export const GithubTicketBadRequestResponseSchema = z.union([
  GithubTicketInvalidResponseSchema,
  ValidationErrorResponse,
]);

export type GithubTicketBadRequestResponse = z.infer<typeof GithubTicketBadRequestResponseSchema>;

/** `409` of link completion: this GitHub account already belongs to another user. */
export const GithubAccountTakenResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(409),
  code: z.literal('auth.github_account_taken'),
});

export type GithubAccountTakenResponse = z.infer<typeof GithubAccountTakenResponseSchema>;

/** `404` of `DELETE /api/auth/linked-accounts/github` when no GitHub account is linked. */
export const GithubAccountNotLinkedResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(404),
  code: z.literal('auth.account_not_linked'),
});

export type GithubAccountNotLinkedResponse = z.infer<typeof GithubAccountNotLinkedResponseSchema>;

/**
 * `409` of `DELETE /api/auth/linked-accounts/github` when GitHub is the account's last way in:
 * there is no password, and this deployment has mail disabled, so no email-link sign-in either.
 */
export const GithubUnlinkLockedOutResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(409),
  code: z.literal('auth.github_unlink_locked_out'),
});

export type GithubUnlinkLockedOutResponse = z.infer<typeof GithubUnlinkLockedOutResponseSchema>;

/** `429` of the flow's routes: too many starts or completions from one client. */
export const GithubRateLimitResponseSchema = z.object({
  statusCode: z.literal(429),
  code: z.literal('auth.too_many_github_requests'),
  message: z.string(),
  retryAfterSeconds: z.int().positive(),
});

export type GithubRateLimitResponse = z.infer<typeof GithubRateLimitResponseSchema>;

/**
 * Sign-in with GitHub from the native apps (UL-495). The app runs the authorization itself, in
 * ASWebAuthenticationSession (iOS) or a Custom Tab (Android), with its own PKCE pair: the
 * verifier never leaves the device until the completion, so a `code` intercepted on the way back
 * to the app (another app claiming the same scheme) is worthless. GitHub still demands the OAuth
 * app's `client_secret` for the exchange, so the api spends the code, never the app.
 *
 * 1. `POST /api/auth/github/native/start` with the S256 challenge → the authorization address
 *    and the `state` the api stored with that challenge.
 * 2. The app opens the address; GitHub returns to `redirectUri` with `?code=…&state=…`. The app
 *    checks that `state` is the one it started with.
 * 3. `POST /api/auth/github/native/complete` with `code`, `state` and the verifier → a session
 *    with the refresh token in the body, like every native sign-in (UL-492).
 */

/** An S256 `code_challenge`: base64url of a sha256 digest without padding, always 43 characters. */
export const GITHUB_PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** A `code_verifier` as RFC 7636 §4.1 defines it: 43–128 unreserved characters. */
export const GITHUB_PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

/** The flow's `state`: 32 random bytes as unpadded base64url, like the ticket. */
export const GITHUB_OAUTH_STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** `POST /api/auth/github/native/link/start`. */
export const GithubNativeStartRequestSchema = z.strictObject({
  codeChallenge: z.string().regex(GITHUB_PKCE_CHALLENGE_PATTERN).meta({
    description: 'base64url(sha256(code_verifier)) without padding: the PKCE S256 challenge.',
  }),
  codeChallengeMethod: z.literal('S256').meta({
    description: 'Only S256: GitHub refuses `plain`, and so does the api.',
  }),
});

export type GithubNativeStartRequest = z.infer<typeof GithubNativeStartRequestSchema>;

/** `POST /api/auth/github/native/start`: unlike a link, a sign-in can create an account. */
export const GithubNativeSignInStartRequestSchema = GithubNativeStartRequestSchema.extend({
  consent: RegistrationConsentSchema.optional(),
  inviteToken: RegistrationInviteTokenSchema.optional(),
});

export type GithubNativeSignInStartRequest = z.infer<typeof GithubNativeSignInStartRequestSchema>;

export const GithubNativeStartResponseSchema = z.object({
  authorizeUrl: z.url().meta({
    description: 'The `github.com/login/oauth/authorize` address to open in the system browser.',
  }),
  state: z.string().regex(GITHUB_OAUTH_STATE_PATTERN).meta({
    description:
      'The state GitHub must echo back; a redirect with any other state is not this flow.',
  }),
  redirectUri: z.string().min(1).meta({
    description:
      'Where GitHub returns: the app scheme or universal link the authentication session waits for.',
  }),
});

export type GithubNativeStartResponse = z.infer<typeof GithubNativeStartResponseSchema>;

/** `POST /api/auth/github/native/complete`. Needs `X-Client: ios|android`. */
export const GithubNativeCompleteRequestSchema = z.strictObject({
  code: z.string().min(1).max(512).meta({
    description: "The `code` of GitHub's redirect to the app.",
    writeOnly: true,
  }),
  state: z.string().regex(GITHUB_OAUTH_STATE_PATTERN).meta({
    description: 'The `state` of the same redirect, as `native/start` returned it.',
  }),
  codeVerifier: z.string().regex(GITHUB_PKCE_VERIFIER_PATTERN).meta({
    description: 'The PKCE verifier the challenge of `native/start` was made from.',
    writeOnly: true,
  }),
});

export type GithubNativeCompleteRequest = z.infer<typeof GithubNativeCompleteRequestSchema>;

/** A native session: both tokens in the body, nothing in cookies. */
export const GithubNativeCompleteResponseSchema = NativeTokenPairSchema;

export type GithubNativeCompleteResponse = z.infer<typeof GithubNativeCompleteResponseSchema>;

/**
 * `400` of `native/complete` when the state is unknown, spent or expired, or the verifier does
 * not match the challenge stored with it. The state is spent either way: the app starts over.
 */
export const GithubStateInvalidResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(400),
  code: z.literal('auth.github_state_invalid'),
});

export type GithubStateInvalidResponse = z.infer<typeof GithubStateInvalidResponseSchema>;

/**
 * `400` of the native completion routes before the flow even starts: `X-Client` is absent
 * (`request.invalid` — the web must use the redirect flow) or is not `ios`/`android`, or the
 * app's `X-App-Version` is missing or malformed (`app.version_invalid`).
 */
export const GithubNativeClientInvalidResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(400),
  code: z.enum(['request.invalid', 'app.client_invalid', 'app.version_invalid']),
});

export type GithubNativeClientInvalidResponse = z.infer<
  typeof GithubNativeClientInvalidResponseSchema
>;

/**
 * Every `400` of `native/complete` and `native/link/complete`: a bad state or verifier, a
 * missing or unknown native `X-Client` or `X-App-Version`, or a body that fails the contract.
 */
export const GithubNativeBadRequestResponseSchema = z.union([
  GithubStateInvalidResponseSchema,
  GithubNativeClientInvalidResponseSchema,
  ValidationErrorResponse,
]);

export type GithubNativeBadRequestResponse = z.infer<typeof GithubNativeBadRequestResponseSchema>;

/** The identity outcomes that refuse a native sign-in; the web flow shows the same codes. */
export const GITHUB_NATIVE_REFUSAL_CODES = [
  'auth.github_no_verified_email',
  'auth.github_no_deliverable_email',
  'auth.github_email_unverified',
  'auth.github_unlinked',
  'auth.github_account_taken',
  'auth.github_email_ambiguous',
  'auth.account_blocked',
  ...REGISTRATION_REFUSAL_CODES,
] as const;

/** `403` of `native/complete`: GitHub proved the account, but it cannot sign in here. */
export const GithubNativeRefusedResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(403),
  code: z.enum(GITHUB_NATIVE_REFUSAL_CODES),
});

export type GithubNativeRefusedResponse = z.infer<typeof GithubNativeRefusedResponseSchema>;

/** `502` of the native completion routes: GitHub refused the code or did not answer. */
export const GithubUpstreamResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(502),
  code: z.literal('auth.github_upstream'),
});

export type GithubUpstreamResponse = z.infer<typeof GithubUpstreamResponseSchema>;

/**
 * `403` of `native/link/complete`: GitHub did not prove the account's primary address.
 *
 * Linking from a native app (UL-776) reuses the sign-in's start and completion bodies:
 * `POST /api/auth/github/native/link/start` takes the same S256 challenge, and
 * `POST /api/auth/github/native/link/complete` the same `code` + `state` + verifier. Its answer
 * is the confirmed `LinkedAccountSchema` above. The signed-in caller is already authenticated,
 * so no session or refresh token is issued.
 */
export const GithubNativeLinkRefusedResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(403),
  code: z.literal('auth.github_no_verified_email'),
});

export type GithubNativeLinkRefusedResponse = z.infer<typeof GithubNativeLinkRefusedResponseSchema>;
