import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { appPublicUrl, type Env } from '../../../core/config/env.js';

const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const API_BASE = 'https://api.github.com';
const REQUEST_TIMEOUT_MS = 5_000;
/** api.github.com refuses requests without a User-Agent; a neutral technical id is enough. */
const USER_AGENT = 'app-api';
/** The scopes the flow needs: the profile for the display name, the addresses for identity. */
const SCOPE = 'read:user user:email';

/** Which OAuth flow a request belongs to: the browser's (UL-160) or the native apps' (UL-495). */
export type GithubFlow = 'web' | 'native';

/** Extra authorization parameters a flow may need; sign-in passes none and stays byte-identical. */
export interface GithubAuthorizeOptions {
  /** GitHub's account picker, for linking where silently using the current account is wrong. */
  prompt?: 'select_account';
}

/** GitHub answered with an error, in an unexpected shape, or not at all: the flow cannot continue. */
export class GithubUpstreamError extends Error {}

const TokenSuccessSchema = z.object({ access_token: z.string().min(1) });

const UserResponseSchema = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1),
  name: z.string().nullable(),
});

export type GithubUser = z.infer<typeof UserResponseSchema>;

const EmailRowSchema = z.object({
  email: z.string().min(1),
  primary: z.boolean(),
  verified: z.boolean(),
});

export type GithubEmailRow = z.infer<typeof EmailRowSchema>;

/**
 * The OAuth app's server side of GitHub: the authorization address, the code exchange and the
 * two API reads. The secret never leaves this class, and every answer is validated before use —
 * an upstream the shape of which changed is a failure, not a null-pointer somewhere downstream.
 */
@Injectable()
export class GithubClient {
  constructor(private readonly config: ConfigService<Env, true>) {}

  /** Both variables present (the env schema already guarantees they come as a pair). */
  isConfigured(): boolean {
    return this.clientId() !== undefined && this.secret() !== undefined;
  }

  /**
   * The native apps' flow (UL-495) is on when its redirect is set and some pair of credentials
   * exists: the native OAuth App's own, else the web one's.
   */
  isNativeConfigured(): boolean {
    return this.nativeRedirectUri() !== undefined && this.credentials('native') !== undefined;
  }

  /** Where the browser is sent to approve the flow. */
  authorizeUrl(
    state: string,
    codeChallenge: string,
    flow: GithubFlow = 'web',
    options: GithubAuthorizeOptions = {},
  ): string {
    const clientId = this.credentials(flow)?.clientId;
    if (!clientId) throw new Error('GitHub OAuth is not configured');
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: this.redirectUri(flow),
      scope: SCOPE,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    if (options.prompt) params.set('prompt', options.prompt);
    return `${AUTHORIZE_URL}?${params.toString()}`;
  }

  /**
   * Exchanges the callback's code for an access token. The PKCE verifier rides here, never in
   * the browser: a stolen code is worthless without it.
   */
  async exchangeCode(code: string, verifier: string, flow: GithubFlow = 'web'): Promise<string> {
    const credentials = this.credentials(flow);
    if (!credentials) throw new Error('GitHub OAuth is not configured');
    const body = {
      client_id: credentials.clientId,
      client_secret: credentials.secret,
      code,
      redirect_uri: this.redirectUri(flow),
      code_verifier: verifier,
    };
    let response: Response;
    try {
      response = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: 'error',
      });
    } catch (error) {
      throw new GithubUpstreamError(
        `token exchange failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!response.ok)
      throw new GithubUpstreamError(`token exchange answered ${String(response.status)}`);
    // GitHub answers 200 with an `error` payload for a refused exchange (a bad or reused code).
    const payload: unknown = await response.json().catch(() => null);
    const success = TokenSuccessSchema.safeParse(payload);
    if (!success.success) throw new GithubUpstreamError('token exchange refused the code');
    return success.data.access_token;
  }

  /** The account's profile: the stable numeric id, the login for display, the name fallback. */
  async fetchUser(token: string): Promise<GithubUser> {
    const payload = await this.apiGet('/user', token);
    const parsed = UserResponseSchema.safeParse(payload);
    if (!parsed.success) throw new GithubUpstreamError('/user answered in an unexpected shape');
    return parsed.data;
  }

  /** Every address of the account; which ones count as proved is the caller's decision. */
  async fetchEmails(token: string): Promise<GithubEmailRow[]> {
    const rows: GithubEmailRow[] = [];
    // GitHub paginates this collection. A full page means there may be more; a short page is
    // the end. Reading only page one can miss the deliverable verified address of a large account.
    for (let page = 1; ; page += 1) {
      const payload = await this.apiGet(`/user/emails?per_page=100&page=${String(page)}`, token);
      const parsed = z.array(EmailRowSchema).safeParse(payload);
      if (!parsed.success) {
        throw new GithubUpstreamError('/user/emails answered in an unexpected shape');
      }
      rows.push(...parsed.data);
      if (parsed.data.length < 100) return rows;
    }
  }

  /**
   * The address GitHub must send the browser back to. In development this is the web app's
   * origin (`http://localhost:3000`): its rewrites pass `/api/*` to the api, so the refresh
   * cookie the flow ends with is set for the web app's host — a callback on the api's own port
   * would plant it where the web app's requests never look.
   */
  callbackUrl(): string {
    const APP_PUBLIC_URL = this.config.get('APP_PUBLIC_URL', { infer: true });
    return `${appPublicUrl({ APP_PUBLIC_URL })}/api/auth/github/callback`;
  }

  /** The native apps' redirect (an app scheme or a universal link), or undefined when unset. */
  nativeRedirectUri(): string | undefined {
    return nonBlank(this.config.get('GITHUB_OAUTH_NATIVE_REDIRECT_URI', { infer: true }));
  }

  private redirectUri(flow: GithubFlow): string {
    if (flow === 'web') return this.callbackUrl();
    const uri = this.nativeRedirectUri();
    if (!uri) throw new Error('GitHub native sign-in is not configured');
    return uri;
  }

  /**
   * The OAuth App a flow uses. The native flow prefers its own app (a custom-scheme callback
   * cannot share the web app's single callback URL) and falls back to the web pair, for a
   * universal link registered as a subpath of the web callback.
   */
  private credentials(flow: GithubFlow): { clientId: string; secret: string } | undefined {
    if (flow === 'native') {
      const clientId = nonBlank(this.config.get('GITHUB_OAUTH_NATIVE_CLIENT_ID', { infer: true }));
      const secret = nonBlank(
        this.config.get('GITHUB_OAUTH_NATIVE_CLIENT_SECRET', { infer: true }),
      );
      if (clientId && secret) return { clientId, secret };
    }
    const clientId = this.clientId();
    const secret = this.secret();
    return clientId && secret ? { clientId, secret } : undefined;
  }

  private async apiGet(path: string, token: string): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(`${API_BASE}${path}`, {
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'user-agent': USER_AGENT,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: 'error',
      });
    } catch (error) {
      throw new GithubUpstreamError(
        `${path} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!response.ok) throw new GithubUpstreamError(`${path} answered ${String(response.status)}`);
    return response.json().catch(() => null);
  }

  private clientId(): string | undefined {
    return nonBlank(this.config.get('GITHUB_OAUTH_CLIENT_ID', { infer: true }));
  }

  private secret(): string | undefined {
    return nonBlank(this.config.get('GITHUB_OAUTH_CLIENT_SECRET', { infer: true }));
  }
}

/**
 * A blank credential still reads as "not configured" (defence in depth), or the flow would start
 * and fail with a 500. The env schema maps compose's `''` to unset, and ConfigService reads only
 * the validated env since UL-585.
 */
function nonBlank(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed;
}
