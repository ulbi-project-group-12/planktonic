import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { decodeJwt, importPKCS8, SignJWT } from 'jose';
import { z } from 'zod';
import type { Env } from '../../../core/config/env.js';
import { APPLE_ISSUER } from './apple-identity-token.verifier.js';

const APPLE_TOKEN_URL = 'https://appleid.apple.com/auth/token';
const APPLE_REVOKE_URL = 'https://appleid.apple.com/auth/revoke';
const REQUEST_TIMEOUT_MS = 10_000;
/** Apple accepts a client secret valid for up to six months; ours lives for one request. */
const CLIENT_SECRET_TTL_S = 5 * 60;

const TokenResponseSchema = z.object({
  refresh_token: z.string().min(1).optional(),
  id_token: z.string().min(1).optional(),
});
/** OAuth error bodies carry a code like `invalid_grant`; never a secret. */
const ErrorResponseSchema = z.object({ error: z.string().max(64) });

export type AppleRevokeResult = 'revoked' | 'failed';

/**
 * The outcome of a code exchange:
 * - `exchanged`: Apple's refresh token and the `sub` of the ID token Apple returned with it, which
 *   ties the code to the identity token it came with.
 * - `rejected`: Apple refused the code itself (`invalid_grant`: spent, expired, forged, or another
 *   client's): the client's fault.
 * - `unavailable`: Apple could not be asked or refused us (`invalid_client`: our key or ids);
 *   `reason` is a log line without secrets.
 */
export type AppleCodeExchange =
  | { kind: 'exchanged'; refreshToken: string; sub: string }
  | { kind: 'rejected' }
  | { kind: 'unavailable'; reason: string };

/**
 * Apple's token endpoints for Sign in with Apple (UL-522): the authorization code is exchanged
 * for a refresh token, which is kept only to revoke the authorization later. Both calls
 * authenticate with a client secret: a short ES256 JWT signed with the team's Sign in with Apple
 * key (APPLE_SIGNIN_TEAM_ID, APPLE_SIGNIN_KEY_ID, APPLE_SIGNIN_PRIVATE_KEY).
 */
@Injectable()
export class AppleAuthClient implements OnModuleInit {
  private readonly logger = new Logger(AppleAuthClient.name);
  private signingKey?: Promise<CryptoKey>;

  constructor(private readonly config: ConfigService<Env, true>) {}

  /**
   * A configured key is imported at startup: a truncated or wrong PEM stops the deploy instead
   * of silently failing every code exchange (sign-ins would work, nothing could be revoked).
   * A blank value is still "not configured" (defence in depth): compose passes
   * `${APPLE_SIGNIN_PRIVATE_KEY:-}`, which the schema maps to unset, and ConfigService reads only
   * the validated env since UL-585.
   */
  async onModuleInit(): Promise<void> {
    if (!this.config.get('APPLE_SIGNIN_PRIVATE_KEY', { infer: true })?.trim()) return;
    try {
      await this.key();
    } catch {
      throw new Error('APPLE_SIGNIN_PRIVATE_KEY is not a valid ES256 PKCS#8 key');
    }
  }

  /** Exchanges an authorization code for Apple's refresh token; never throws. */
  async exchangeCode(
    code: string,
    clientId: string,
    redirectUri: string | null,
  ): Promise<AppleCodeExchange> {
    let response: Response;
    try {
      const form = new URLSearchParams({
        client_id: clientId,
        client_secret: await this.clientSecret(clientId),
        code,
        grant_type: 'authorization_code',
      });
      // A web authorization (Services ID) must name the return URL it was issued for.
      if (redirectUri) form.set('redirect_uri', redirectUri);
      response = await this.post(APPLE_TOKEN_URL, form);
    } catch (error) {
      return { kind: 'unavailable', reason: error instanceof Error ? error.name : 'unknown' };
    }
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const error = ErrorResponseSchema.safeParse(body);
      const code = error.success ? error.data.error : `HTTP ${String(response.status)}`;
      if (code === 'invalid_grant') return { kind: 'rejected' };
      if (code === 'invalid_client') {
        // Our side: the key, key id, team id or client id do not match Apple's records.
        this.logger.error('Apple refused our client credentials (invalid_client)');
      }
      return { kind: 'unavailable', reason: code };
    }
    const parsed = TokenResponseSchema.safeParse(body);
    if (!parsed.success || !parsed.data.refresh_token || !parsed.data.id_token) {
      return { kind: 'unavailable', reason: 'unexpected token response' };
    }
    // Straight from Apple over TLS in answer to our authenticated request: its claims need no
    // signature check of their own.
    let sub: unknown;
    try {
      ({ sub } = decodeJwt(parsed.data.id_token));
    } catch {
      return { kind: 'unavailable', reason: 'unreadable id_token' };
    }
    if (typeof sub !== 'string' || !sub) {
      return { kind: 'unavailable', reason: 'id_token without sub' };
    }
    return { kind: 'exchanged', refreshToken: parsed.data.refresh_token, sub };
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
