import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Ip,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery } from '@nestjs/swagger';
import {
  type GithubCompleteRequest,
  GithubCompleteRequestSchema,
  type GithubCompleteResponse,
  GithubCompleteResponseSchema,
  type GithubLinkCompleteRequest,
  GithubLinkCompleteRequestSchema,
  type GithubLinkStartResponse,
  GithubLinkStartResponseSchema,
  GithubRateLimitResponseSchema,
  GithubTicketBadRequestResponseSchema,
  GithubAccountTakenResponseSchema,
  type GithubNativeCompleteRequest,
  GithubNativeCompleteRequestSchema,
  type GithubNativeCompleteResponse,
  GithubNativeCompleteResponseSchema,
  GithubNativeBadRequestResponseSchema,
  GithubNativeLinkRefusedResponseSchema,
  GithubNativeRefusedResponseSchema,
  type GithubNativeSignInStartRequest,
  GithubNativeSignInStartRequestSchema,
  type GithubNativeStartRequest,
  GithubNativeStartRequestSchema,
  type GithubNativeStartResponse,
  GithubNativeStartResponseSchema,
  GithubUpstreamResponseSchema,
  HttpErrorResponse,
  type LinkedAccount,
  LinkedAccountSchema,
  LoginTwoFactorRequiredResponseSchema,
  type RegistrationConsent,
  RegistrationConsentSchema,
} from '@app/contracts';
import { z } from 'zod';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import { apiError } from '../../../core/errors/api-error.js';
import { appPublicUrl, type Env } from '../../../core/config/env.js';
import { ConfigService } from '@nestjs/config';
import { isCanonicalHost } from '../../../core/http/canonical-host.js';
import { navigationLocale, requestLocale } from '../../../core/i18n/request-locale.js';
import { RequireAccess } from '../../../core/access/access.decorator.js';
import { Public } from '../decorators/public.decorator.js';
import { CurrentUser } from '../decorators/current-user.decorator.js';
import type { AuthenticatedUser } from '../auth.request.js';
import { refreshCookieValue } from '../session/session.cookie.js';
import { safeNextPath } from '../email-link/next-path.js';
import type { RequestHeaders } from '../../../core/client/client-platform.js';
import { requestSessionClient, SessionClient } from '../session/session-client.js';
import { hashInviteToken } from '../../workspace/invite-token.js';
import {
  clearInviteStartCookie,
  clearOauthNonceCookie,
  parseInviteStartCookie,
  parseOauthNonceCookie,
} from './github.secrets.js';
import { GithubOAuthService } from './github.service.js';

interface HeaderRequest {
  headers: {
    'user-agent'?: string;
    'accept-language'?: string;
    cookie?: string;
    host?: string;
    'x-forwarded-host'?: string;
    'sec-fetch-site'?: string;
  };
}

interface FlowResponse {
  setHeader(name: string, value: string | string[]): unknown;
  redirect(status: number, url: string): unknown;
}

/** Express may turn repeated query parameters into arrays/objects; OAuth treats them as absent. */
function singleQueryValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * The consent of a sign-in start (UL-759). The start is a plain navigation, so the versions come as
 * query parameters, and any site could link here with them. They count only when the browser says
 * the navigation came from our own pages: a consent nobody gave must not be stored. Without that
 * proof the sign-in goes on without a consent. `invalid`: our page sent a version the api does not
 * know, or only one of the two.
 */
function navigationConsent(
  request: HeaderRequest,
  privacyPolicyVersion: unknown,
  termsVersion: unknown,
): RegistrationConsent | 'invalid' | undefined {
  if (privacyPolicyVersion === undefined && termsVersion === undefined) return undefined;
  const site = request.headers['sec-fetch-site'];
  // `same-site`: this start was first moved here from another of our hosts.
  if (site !== 'same-origin' && site !== 'same-site') return undefined;
  const consent = RegistrationConsentSchema.safeParse({ privacyPolicyVersion, termsVersion });
  return consent.success ? consent.data : 'invalid';
}

/**
 * Converts the contract-shaped 429 of the JSON routes into a `Retry-After` header too, for
 * clients that do not read the body (same rule as the email-link routes).
 */
async function withRetryAfter<T>(response: FlowResponse, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof HttpException && error.getStatus() === 429) {
      const limit = GithubRateLimitResponseSchema.safeParse(error.getResponse());
      if (limit.success) response.setHeader('Retry-After', String(limit.data.retryAfterSeconds));
    }
    throw error;
  }
}

/**
 * The web has the redirect flow with its browser binding; a native-flow completion would carry
 * no cookie the web app could refresh with. Only a native client may spend a native flow.
 */
function requireNativeClient(headers: RequestHeaders): SessionClient {
  const client = requestSessionClient(headers);
  if (client === SessionClient.WEB) {
    throw apiError(400, 'request.invalid', {
      message: 'The native GitHub flow needs X-Client: ios or android',
    });
  }
  return client;
}

/**
 * Browser sign-in with GitHub (UL-160). The two GET routes are the redirect chain — the browser
 * is mid-navigation there, so they answer only redirects, never JSON: failures land on the web
 * app's pages with the error code in the fragment. The POST routes are ordinary JSON endpoints
 * the web app calls after reading that fragment.
 */
@Controller('auth/github')
export class GithubController {
  constructor(
    private readonly service: GithubOAuthService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** Error redirects of the GET chain are absolute, like the service's: the api may be
   *  reached on its own host in development, where a relative target would strand the browser.
   *  A validated return address rides along, so "back to sign in" keeps an invitation. */
  private doneRedirect(code: string, next: string | null = null): string {
    const query = next ? `?next=${encodeURIComponent(next)}` : '';
    return `${this.appUrl()}/login/github${query}#error=${code}`;
  }

  private appUrl(): string {
    const APP_PUBLIC_URL = this.config.get('APP_PUBLIC_URL', { infer: true });
    return appPublicUrl({ APP_PUBLIC_URL });
  }

  private isCanonicalHost(request: HeaderRequest, ip: string): boolean {
    return isCanonicalHost(this.config, request, ip);
  }

  @Get()
  @Public()
  @ApiOperation({
    summary: 'Start sign-in with GitHub',
    description:
      'Redirects to GitHub authorization with state and PKCE, or to the done page with an error fragment. The `registration_invite` cookie carries the token of a workspace invitation, for a new account when registration is by invitation only.',
    operationId: 'Auth_startGithub',
  })
  @ApiQuery({
    name: 'privacyPolicyVersion',
    required: false,
    type: String,
    description:
      'The version of the privacy policy the person accepted on the registration page; goes with `termsVersion`.',
  })
  @ApiQuery({
    name: 'termsVersion',
    required: false,
    type: String,
    description: 'The version of the terms of use the person accepted on the registration page.',
  })
  async start(
    @Query('next') next: string | undefined,
    @Ip() ip: string,
    @Req() request: HeaderRequest,
    @Res() response: FlowResponse,
    @Query('privacyPolicyVersion') privacyPolicyVersion?: string,
    @Query('termsVersion') termsVersion?: string,
  ): Promise<void> {
    // The invitation comes in a cookie of this address, never in the address itself (UL-962). It
    // serves one start, so every answer below clears it.
    const inviteToken = parseInviteStartCookie(request.headers.cookie);
    const clearInvite = clearInviteStartCookie(process.env.NODE_ENV === 'production');
    if (inviteToken !== undefined) response.setHeader('Set-Cookie', clearInvite);
    // The flow binds the browser with a host-only cookie and ends on the canonical app host
    // (the redirect_uri registered at GitHub), so it must also *start* there: a deployment that
    // serves the app on two hosts would otherwise set the nonce on one host and check it on
    // the other. A start on any other host is first moved to the canonical one — no state is
    // spent, no flow cookie is set — and only that second, same-host pass begins the real flow.
    const nextValue = singleQueryValue(next);
    if (!this.isCanonicalHost(request, ip)) {
      const query = new URLSearchParams();
      for (const [name, value] of Object.entries({
        next: nextValue,
        privacyPolicyVersion: singleQueryValue(privacyPolicyVersion),
        termsVersion: singleQueryValue(termsVersion),
      })) {
        if (value) query.set(name, value);
      }
      const search = query.size > 0 ? `?${query.toString()}` : '';
      response.redirect(302, `${this.appUrl()}/api/auth/github${search}`);
      return;
    }
    // A plain navigation from the sign-in page: the interface language is in the switcher's
    // cookie, not in Accept-Language. A new account keeps the language the person chose.
    const locale = navigationLocale(request.headers.cookie, request.headers['accept-language']);
    const safeNext = safeNextPath(nextValue);
    const consent = navigationConsent(request, privacyPolicyVersion, termsVersion);
    if (consent === 'invalid') {
      // Nothing is stored for a version the api does not know; the page asks to start again.
      response.redirect(302, this.doneRedirect('auth.github_state_invalid', safeNext));
      return;
    }
    let flow;
    try {
      flow = await this.service.startLogin(
        safeNext,
        locale,
        ip,
        consent,
        inviteToken === undefined ? undefined : hashInviteToken(inviteToken),
      );
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 429) {
        response.redirect(302, this.doneRedirect('auth.too_many_github_requests', safeNext));
        return;
      }
      // A dead Redis must not end a browser navigation in a JSON error: same treatment as an
      // unconfigured OAuth — the landing page explains.
      if (error instanceof HttpException && error.getStatus() === 503) {
        response.redirect(302, this.doneRedirect('auth.github_unavailable', safeNext));
        return;
      }
      throw error;
    }
    if (!flow) {
      response.redirect(302, this.doneRedirect('auth.github_unavailable', safeNext));
      return;
    }
    response.setHeader(
      'Set-Cookie',
      inviteToken === undefined ? flow.nonceCookie : [flow.nonceCookie, clearInvite],
    );
    response.redirect(302, flow.authorizeUrl);
  }

  @Get('callback')
  @Public()
  @ApiOperation({
    summary: 'GitHub OAuth callback',
    description:
      'Verifies state and nonce, resolves the identity and redirects to the web app with a one-time ticket (or an error) in the fragment.',
    operationId: 'Auth_githubCallback',
  })
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Req() request: HeaderRequest,
    @Res() response: FlowResponse,
  ): Promise<void> {
    const codeValue = singleQueryValue(code);
    const stateValue = singleQueryValue(state);
    const errorValue = singleQueryValue(error);
    const nonce = stateValue
      ? parseOauthNonceCookie(request.headers.cookie, stateValue)
      : undefined;
    const result = await this.service.handleCallback(
      { code: codeValue, state: stateValue, error: errorValue },
      nonce,
    );
    response.setHeader('Set-Cookie', result.cookies);
    response.redirect(302, result.redirectUrl);
  }

  @Post('complete')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Spend the sign-in ticket',
    description:
      'The one-time ticket of the redirect fragment becomes an ordinary session: an access token in the body, the refresh token in the cookie. An account with two-factor authentication answers the 401 challenge of the password sign-in instead.',
    operationId: 'Auth_githubComplete',
  })
  @ApiZodResponse(
    200,
    'Access token issued, with the stored return address',
    GithubCompleteResponseSchema,
  )
  @ApiZodResponse(
    400,
    'Invalid, used or expired ticket, or a body that fails the contract',
    GithubTicketBadRequestResponseSchema,
  )
  @ApiZodResponse(
    401,
    'The account is no longer active, or the second factor is due',
    z.union([LoginTwoFactorRequiredResponseSchema, HttpErrorResponse]),
  )
  @ApiZodResponse(429, 'Too many attempts from this client', GithubRateLimitResponseSchema)
  @ApiZodResponse(503, 'Sign-in is unavailable', HttpErrorResponse)
  complete(
    @Body({ schema: GithubCompleteRequestSchema }) body: GithubCompleteRequest,
    @Ip() ip: string,
    @Req() request: HeaderRequest,
    @Res({ passthrough: true }) response: FlowResponse,
  ): Promise<GithubCompleteResponse> {
    return withRetryAfter(response, async () => {
      const { accessToken, refreshToken, next, cookieState } = await this.service.completeLogin(
        body.ticket,
        request.headers.cookie,
        request.headers['user-agent'],
        requestLocale(request.headers['accept-language']),
        ip,
      );
      const secure = process.env.NODE_ENV === 'production';
      response.setHeader('Set-Cookie', [
        refreshCookieValue(refreshToken, secure),
        clearOauthNonceCookie(cookieState, secure),
      ]);
      return next ? { accessToken, next } : { accessToken };
    });
  }

  @Post('native/start')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start sign-in with GitHub from a native app',
    description:
      "Stores the app's PKCE S256 challenge under a new state and returns the GitHub authorization address for the native redirect (UL-495). The app opens it in ASWebAuthenticationSession or a Custom Tab.",
    operationId: 'Auth_startGithubNative',
  })
  @ApiZodResponse(200, 'The authorization address and its state', GithubNativeStartResponseSchema)
  @ApiZodResponse(400, 'A body that fails the contract', HttpErrorResponse)
  @ApiZodResponse(429, 'Too many attempts from this client', GithubRateLimitResponseSchema)
  @ApiZodResponse(503, 'Sign-in with GitHub is unavailable', HttpErrorResponse)
  startNative(
    @Body({ schema: GithubNativeSignInStartRequestSchema }) body: GithubNativeSignInStartRequest,
    @Ip() ip: string,
    @Req() request: HeaderRequest,
    @Res({ passthrough: true }) response: FlowResponse,
  ): Promise<GithubNativeStartResponse> {
    return withRetryAfter(response, async () => {
      const flow = await this.service.startNativeLogin(
        body.codeChallenge,
        requestLocale(request.headers['accept-language']),
        ip,
        body.consent,
        body.inviteToken === undefined ? undefined : hashInviteToken(body.inviteToken),
      );
      if (!flow) throw apiError(503, 'auth.github_unavailable');
      return flow;
    });
  }

  @Post('native/complete')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Finish sign-in with GitHub in a native app',
    description:
      "Exchanges the code of GitHub's redirect with the app's PKCE verifier and starts a native session: both tokens in the body, no cookie. Needs `X-Client: ios|android`; the web keeps the redirect flow. An account with two-factor authentication answers the 401 challenge of the password sign-in instead.",
    operationId: 'Auth_completeGithubNative',
  })
  @ApiZodResponse(200, 'A native session', GithubNativeCompleteResponseSchema)
  @ApiZodResponse(
    400,
    'Unknown, spent or expired state, a verifier that does not match, a request without a native X-Client, or a body that fails the contract',
    GithubNativeBadRequestResponseSchema,
  )
  @ApiZodResponse(
    401,
    'The account is no longer active, or the second factor is due',
    z.union([LoginTwoFactorRequiredResponseSchema, HttpErrorResponse]),
  )
  @ApiZodResponse(403, 'This GitHub account cannot sign in here', GithubNativeRefusedResponseSchema)
  @ApiZodResponse(429, 'Too many attempts from this client', GithubRateLimitResponseSchema)
  @ApiZodResponse(502, 'GitHub refused the code or did not answer', GithubUpstreamResponseSchema)
  @ApiZodResponse(503, 'Sign-in with GitHub is unavailable', HttpErrorResponse)
  completeNative(
    @Body({ schema: GithubNativeCompleteRequestSchema }) body: GithubNativeCompleteRequest,
    @Ip() ip: string,
    @Req() request: HeaderRequest & { headers: RequestHeaders },
    @Res({ passthrough: true }) response: FlowResponse,
  ): Promise<GithubNativeCompleteResponse> {
    const client = requireNativeClient(request.headers);
    return withRetryAfter(response, async () => {
      const { accessToken, refreshToken } = await this.service.completeNativeLogin(
        body,
        request.headers['user-agent'],
        ip,
        client,
      );
      return { accessToken, refreshToken };
    });
  }

  @Post('native/link/start')
  @RequireAccess({ kind: 'authenticated' })
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Start linking a GitHub account from a native app',
    description:
      "Stores the app's PKCE S256 challenge with the signed-in user's id under a new state and returns the GitHub authorization address for the native redirect (UL-776). The address asks GitHub for the account picker, so the wrong account is not linked silently.",
    operationId: 'Auth_startGithubNativeLink',
  })
  @ApiZodResponse(200, 'The authorization address and its state', GithubNativeStartResponseSchema)
  @ApiZodResponse(400, 'A body that fails the contract', HttpErrorResponse)
  @ApiZodResponse(429, 'Too many attempts from this client', GithubRateLimitResponseSchema)
  @ApiZodResponse(503, 'Sign-in with GitHub is unavailable', HttpErrorResponse)
  startNativeLink(
    @Body({ schema: GithubNativeStartRequestSchema }) body: GithubNativeStartRequest,
    @CurrentUser() user: AuthenticatedUser,
    @Ip() ip: string,
    @Res({ passthrough: true }) response: FlowResponse,
  ): Promise<GithubNativeStartResponse> {
    return withRetryAfter(response, async () => {
      const flow = await this.service.startNativeLink(user.id, body.codeChallenge, ip);
      if (!flow) throw apiError(503, 'auth.github_unavailable');
      return flow;
    });
  }

  @Post('native/link/complete')
  @RequireAccess({ kind: 'authenticated' })
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Finish linking a GitHub account in a native app',
    description:
      "Exchanges the code of GitHub's redirect with the app's PKCE verifier and links the account to the signed-in caller, like the web settings confirmation (UL-776). Needs `X-Client: ios|android`.",
    operationId: 'Auth_completeGithubNativeLink',
  })
  @ApiZodResponse(200, 'The account is linked', LinkedAccountSchema)
  @ApiZodResponse(
    400,
    'Unknown, spent or expired state, a state of another user or of a sign-in flow, a verifier that does not match, a request without a native X-Client, or a body that fails the contract',
    GithubNativeBadRequestResponseSchema,
  )
  @ApiZodResponse(401, 'The account is no longer active', HttpErrorResponse)
  @ApiZodResponse(
    403,
    'GitHub vouches for no verified email',
    GithubNativeLinkRefusedResponseSchema,
  )
  @ApiZodResponse(
    409,
    'This GitHub account belongs to another user',
    GithubAccountTakenResponseSchema,
  )
  @ApiZodResponse(429, 'Too many attempts from this client', GithubRateLimitResponseSchema)
  @ApiZodResponse(502, 'GitHub refused the code or did not answer', GithubUpstreamResponseSchema)
  @ApiZodResponse(503, 'Sign-in with GitHub is unavailable', HttpErrorResponse)
  completeNativeLink(
    @Body({ schema: GithubNativeCompleteRequestSchema }) body: GithubNativeCompleteRequest,
    @CurrentUser() user: AuthenticatedUser,
    @Ip() ip: string,
    @Req() request: HeaderRequest & { headers: RequestHeaders },
    @Res({ passthrough: true }) response: FlowResponse,
  ): Promise<LinkedAccount> {
    requireNativeClient(request.headers);
    return withRetryAfter(response, () => this.service.completeNativeLink(body, user.id, ip));
  }

  @Post('link')
  @RequireAccess({ kind: 'authenticated' })
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Start linking a GitHub account',
    description:
      'The signed-in user is sent to GitHub authorization; the settings screen confirms the link afterwards, so a flow one person starts cannot attach a GitHub account to another account.',
    operationId: 'Auth_startGithubLink',
  })
  @ApiZodResponse(200, 'The GitHub authorization address', GithubLinkStartResponseSchema)
  @ApiZodResponse(400, 'The flow must start on the canonical application host', HttpErrorResponse)
  @ApiZodResponse(429, 'Too many attempts from this client', GithubRateLimitResponseSchema)
  @ApiZodResponse(503, 'Sign-in with GitHub is unavailable', HttpErrorResponse)
  async startLink(
    @CurrentUser() user: AuthenticatedUser,
    @Ip() ip: string,
    @Req() request: HeaderRequest,
    @Res({ passthrough: true }) response: FlowResponse,
  ): Promise<GithubLinkStartResponse> {
    // A POST cannot be moved to another host by a browser navigation in the same way the GET
    // flow can. Refuse before any state is written or nonce cookie is set: a link started on
    // the wrong host would otherwise become impossible to complete on the canonical callback.
    if (!this.isCanonicalHost(request, ip)) {
      throw apiError(400, 'request.invalid', {
        message: 'GitHub linking must start on the canonical application host',
      });
    }
    return withRetryAfter(response, async () => {
      const flow = await this.service.startLink(
        user.id,
        requestLocale(request.headers['accept-language']),
        ip,
      );
      if (!flow) {
        throw apiError(503, 'service.unavailable', {
          message: 'Sign-in with GitHub is unavailable',
        });
      }
      response.setHeader('Set-Cookie', flow.nonceCookie);
      return { authorizeUrl: flow.authorizeUrl };
    });
  }

  @Post('link/complete')
  @RequireAccess({ kind: 'authenticated' })
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Confirm linking a GitHub account',
    description: 'Spends the link ticket of the settings redirect fragment.',
    operationId: 'Auth_completeGithubLink',
  })
  @ApiZodResponse(200, 'The account is linked', LinkedAccountSchema)
  @ApiZodResponse(
    400,
    'Invalid, used or expired ticket, or a body that fails the contract',
    GithubTicketBadRequestResponseSchema,
  )
  @ApiZodResponse(401, 'The account is no longer active', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'This GitHub account belongs to another user',
    GithubAccountTakenResponseSchema,
  )
  @ApiZodResponse(429, 'Too many attempts from this client', GithubRateLimitResponseSchema)
  @ApiZodResponse(503, 'GitHub linking is unavailable', HttpErrorResponse)
  completeLink(
    @Body({ schema: GithubLinkCompleteRequestSchema }) body: GithubLinkCompleteRequest,
    @CurrentUser() user: AuthenticatedUser,
    @Ip() ip: string,
    @Req() request: HeaderRequest,
    @Res({ passthrough: true }) response: FlowResponse,
  ) {
    return withRetryAfter(response, async () => {
      const linked = await this.service.completeLink(
        body.ticket,
        user.id,
        request.headers.cookie,
        ip,
      );
      const secure = process.env.NODE_ENV === 'production';
      response.setHeader('Set-Cookie', clearOauthNonceCookie(linked.cookieState, secure));
      return linked.account;
    });
  }
}
