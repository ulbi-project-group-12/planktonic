import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import type { Env } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';

/** Google's signing keys (rotated by Google; jose caches them and refetches an unknown `kid`). */
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
/** Google issues ID tokens under either spelling of its issuer. */
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const JWKS_TIMEOUT_MS = 5_000;

/** The errors that mean the token itself is bad (as opposed to Google being unreachable). */
const TOKEN_FAULTS = [
  errors.JWTClaimValidationFailed,
  errors.JWTExpired,
  errors.JWTInvalid,
  errors.JWSInvalid,
  errors.JWSSignatureVerificationFailed,
  errors.JOSEAlgNotAllowed,
  errors.JOSENotSupported,
  errors.JWKSNoMatchingKey,
  errors.JWKSMultipleMatchingKeys,
];

/** `email_verified` is a boolean in current tokens; older ones carried the string form. */
const PayloadSchema = z.object({
  sub: z.string().min(1).max(255),
  email: z.string().min(3).max(320).optional(),
  email_verified: z.union([z.boolean(), z.enum(['true', 'false'])]).optional(),
  name: z.string().optional(),
  nonce: z.string().optional(),
});

export interface GoogleIdentity {
  /** Google's stable account id: the link key, never the address. */
  sub: string;
  /** The address only when Google says it is verified; null otherwise. */
  verifiedEmail: string | null;
  name: string | null;
  nonce: string | null;
}

/**
 * Verifies a Google ID token (UL-526): RS256 signature against Google's published keys, issuer,
 * expiry, and an audience that is one of this deployment's OAuth client ids. Only then are the
 * claims read. The token is a bearer credential, so nothing about it is trusted before this.
 */
@Injectable()
export class GoogleIdTokenVerifier {
  private remoteKeys?: JWTVerifyGetKey;

  constructor(private readonly config: ConfigService<Env, true>) {}

  /** The accepted `aud` values: the web client (also Android's server client) and iOS. */
  audiences(): string[] {
    return [
      this.config.get('GOOGLE_OAUTH_WEB_CLIENT_ID', { infer: true }),
      this.config.get('GOOGLE_OAUTH_IOS_CLIENT_ID', { infer: true }),
    ].flatMap((value) => {
      const trimmed = typeof value === 'string' ? value.trim() : '';
      return trimmed ? [trimmed] : [];
    });
  }

  /** The web client id, which the web app initializes Google Identity Services with. */
  webClientId(): string | null {
    const value = this.config.get('GOOGLE_OAUTH_WEB_CLIENT_ID', { infer: true });
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  isConfigured(): boolean {
    return this.audiences().length > 0;
  }

  /**
   * The verified identity, or null for a token that does not check out. Google being unreachable
   * is not the token's fault: that is a 503, so a person is not told their sign-in was invalid.
   */
  async verify(idToken: string): Promise<GoogleIdentity | null> {
    let payload: unknown;
    try {
      ({ payload } = await jwtVerify(idToken, this.keys(), {
        issuer: GOOGLE_ISSUERS,
        audience: this.audiences(),
        algorithms: ['RS256'],
        requiredClaims: ['exp', 'iat'],
      }));
    } catch (error) {
      // Only a fault of the token is the token's: anything else (Google's key endpoint down or
      // answering garbage, a timeout) is a 503, so a person is not told their sign-in was invalid.
      if (TOKEN_FAULTS.some((fault) => error instanceof fault)) return null;
      throw apiError(503, 'auth.external_unavailable');
    }
    const parsed = PayloadSchema.safeParse(payload);
    if (!parsed.success) return null;
    const claims = parsed.data;
    const verified = claims.email_verified === true || claims.email_verified === 'true';
    return {
      sub: claims.sub,
      verifiedEmail: verified && claims.email ? claims.email : null,
      name: claims.name?.trim() ? claims.name : null,
      nonce: claims.nonce ?? null,
    };
  }

  /** Google's key set; the tests replace this with a local one. */
  protected keys(): JWTVerifyGetKey {
    this.remoteKeys ??= createRemoteJWKSet(new URL(GOOGLE_JWKS_URL), {
      timeoutDuration: JWKS_TIMEOUT_MS,
    });
    return this.remoteKeys;
  }
}
