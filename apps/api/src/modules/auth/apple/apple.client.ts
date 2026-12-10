import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { importPKCS8, SignJWT } from 'jose';
import { z } from 'zod';
import type { Env } from '../../../core/config/env.js';
import { APPLE_ISSUER } from './apple-identity-token.verifier.js';

const APPLE_TOKEN_URL = 'https://appleid.apple.com/auth/token';
const APPLE_REVOKE_URL = 'https://appleid.apple.com/auth/revoke';
const REQUEST_TIMEOUT_MS = 10_000;
/** Apple accepts a client secret valid for up to six months; ours lives for one request. */
const CLIENT_SECRET_TTL_S = 5 * 60;

const TokenResponseSchema = z.object({ refresh_token: z.string().min(1).optional() });

export type AppleRevokeResult = 'revoked' | 'failed';

/**
 * Apple's token endpoints for Sign in with Apple (UL-522): the authorization code is exchanged
 * for a refresh token, which is kept only to revoke the authorization later. Both calls
 * authenticate with a client secret: a short ES256 JWT signed with the team's Sign in with Apple
 * key (APPLE_SIGNIN_TEAM_ID, APPLE_SIGNIN_KEY_ID, APPLE_SIGNIN_PRIVATE_KEY).
 */
@Injectable()
export class AppleAuthClient {
  private signingKey?: Promise<CryptoKey>;

  constructor(private readonly config: ConfigService<Env, true>) {}

  /**
   * Apple's refresh token for `code`, issued to `clientId`; null when Apple refuses the code
   * (spent, expired, another client's) or answers without one. Network failures throw.
   */
  async exchangeCode(
    code: string,
    clientId: string,
    redirectUri: string | null,
  ): Promise<string | null> {
    const form = new URLSearchParams({
      client_id: clientId,
      client_secret: await this.clientSecret(clientId),
      code,
      grant_type: 'authorization_code',
    });
    // A web authorization (Services ID) must name the return URL it was issued for.
    if (redirectUri) form.set('redirect_uri', redirectUri);
    const response = await this.post(APPLE_TOKEN_URL, form);
    if (!response.ok) return null;
    const parsed = TokenResponseSchema.safeParse(await response.json().catch(() => null));
    return parsed.success ? (parsed.data.refresh_token ?? null) : null;
  }

  /** Revokes the authorization behind `refreshToken`; Apple answers 200 for a revoked one too. */
  async revoke(refreshToken: string, clientId: string): Promise<AppleRevokeResult> {
    const form = new URLSearchParams({
      client_id: clientId,
      client_secret: await this.clientSecret(clientId),
      token: refreshToken,
      token_type_hint: 'refresh_token',
    });
    const response = await this.post(APPLE_REVOKE_URL, form);
    return response.ok ? 'revoked' : 'failed';
  }

  /** The client secret JWT Apple's token endpoints authenticate `clientId` with. */
  async clientSecret(clientId: string, now = Date.now()): Promise<string> {
    const issuedAt = Math.floor(now / 1000);
    return new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: this.required('APPLE_SIGNIN_KEY_ID') })
      .setIssuer(this.required('APPLE_SIGNIN_TEAM_ID'))
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + CLIENT_SECRET_TTL_S)
      .setAudience(APPLE_ISSUER)
      .setSubject(clientId)
      .sign(await this.key());
  }

  /** The HTTP call; the tests replace it. */
  protected post(url: string, form: URLSearchParams): Promise<Response> {
    return fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }

  private key(): Promise<CryptoKey> {
    this.signingKey ??= importPKCS8(
      // Env files and secret stores often keep a PEM on one line with `\n` escapes.
      this.required('APPLE_SIGNIN_PRIVATE_KEY').replaceAll('\\n', '\n'),
      'ES256',
    ).catch((error: unknown) => {
      this.signingKey = undefined;
      throw error;
    });
    return this.signingKey;
  }

  private required(
    name: 'APPLE_SIGNIN_TEAM_ID' | 'APPLE_SIGNIN_KEY_ID' | 'APPLE_SIGNIN_PRIVATE_KEY',
  ): string {
    const value = this.config.get(name, { infer: true });
    if (typeof value !== 'string' || !value.trim()) {
      // The env schema requires the key with either Apple id; this guards a misconfigured test.
      throw new Error(`${name} is not configured`);
    }
    return value.trim();
  }
}
