import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import type { Env } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';

/** Apple's signing keys (rotated by Apple; jose caches them and refetches an unknown `kid`). */
const APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys';
export const APPLE_ISSUER = 'https://appleid.apple.com';
const JWKS_TIMEOUT_MS = 5_000;
/** Apple's private email relay: a working address that forwards to the person's real one. */
const PRIVATE_RELAY_DOMAIN = '@privaterelay.appleid.com';

/** The errors that mean the token itself is bad (as opposed to Apple being unreachable). */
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

/** Apple sends these booleans as booleans or as the strings "true"/"false". */
const AppleBoolean = z.union([z.boolean(), z.enum(['true', 'false'])]).optional();

const PayloadSchema = z.object({
  sub: z.string().min(1).max(255),
  aud: z.union([z.string(), z.array(z.string())]),
  email: z.string().min(3).max(320).optional(),
  email_verified: AppleBoolean,
  is_private_email: AppleBoolean,
  nonce: z.string().min(1).max(256).optional(),
});

export interface AppleIdentity {
  /** Apple's stable, team-scoped user id: the link key, never the address. */
  sub: string;
  /** The client id the token was issued to (bundle id or Services ID); the code exchange uses it. */
  audience: string;
  /** The address only when Apple vouches for it (relay addresses always are); null otherwise. */
  verifiedEmail: string | null;
  /** True for a private relay address ("Hide My Email"). */
  privateRelay: boolean;
  nonce: string | null;
}

const isTrue = (value: boolean | 'true' | 'false' | undefined) =>
  value === true || value === 'true';

/**
 * Verifies a Sign in with Apple identity token (UL-522): ES256 signature against Apple's
 * published keys (chosen by `kid`), issuer, expiry, and an audience that is this deployment's iOS
 * bundle id or Services ID. Only then are the claims read.
 */
@Injectable()
export class AppleIdentityTokenVerifier {
  private remoteKeys?: JWTVerifyGetKey;

  constructor(private readonly config: ConfigService<Env, true>) {}

  /** The accepted `aud` values: the iOS bundle id and the Services ID (web and Android). */
  audiences(): string[] {
    return [this.bundleId(), this.servicesId()].flatMap((value) => (value ? [value] : []));
  }

  bundleId(): string | null {
    return this.read('APPLE_SIGNIN_BUNDLE_ID');
  }

  /** The Services ID, which the web initializes Sign in with Apple JS with. */
  servicesId(): string | null {
    return this.read('APPLE_SIGNIN_SERVICES_ID');
  }

  isConfigured(): boolean {
    return this.audiences().length > 0;
  }

  /**
   * The verified identity, or null for a token that does not check out. Apple being unreachable
   * is not the token's fault: that is a 503, so a person is not told their sign-in was invalid.
   */
  async verify(identityToken: string): Promise<AppleIdentity | null> {
    let payload: unknown;
    try {
      ({ payload } = await jwtVerify(identityToken, this.keys(), {
        issuer: APPLE_ISSUER,
        audience: this.audiences(),
        algorithms: ['ES256'],
        requiredClaims: ['exp', 'iat'],
      }));
    } catch (error) {
      // Only a fault of the token is the token's: anything else (Apple's key endpoint down or
      // answering garbage, a timeout) is a 503, so a person is not told their sign-in was invalid.
      if (TOKEN_FAULTS.some((fault) => error instanceof fault)) return null;
      throw apiError(503, 'auth.external_unavailable');
    }
    const parsed = PayloadSchema.safeParse(payload);
    if (!parsed.success) return null;
    const claims = parsed.data;
    const accepted = this.audiences();
    const audience = (Array.isArray(claims.aud) ? claims.aud : [claims.aud]).find((value) =>
      accepted.includes(value),
    );
    if (!audience) return null;
    const email = claims.email?.trim().toLowerCase();
    const privateRelay =
      isTrue(claims.is_private_email) || (email?.endsWith(PRIVATE_RELAY_DOMAIN) ?? false);
    // Apple verifies every address it hands out; a relay address is Apple's own and always works.
    const verified = isTrue(claims.email_verified) || (privateRelay && email !== undefined);
    return {
      sub: claims.sub,
      audience,
      verifiedEmail: verified && email ? email : null,
      privateRelay,
      nonce: claims.nonce ?? null,
    };
  }

  /** Apple's key set; the tests replace this with a local one. */
  protected keys(): JWTVerifyGetKey {
    this.remoteKeys ??= createRemoteJWKSet(new URL(APPLE_JWKS_URL), {
      timeoutDuration: JWKS_TIMEOUT_MS,
    });
    return this.remoteKeys;
  }

  private read(name: 'APPLE_SIGNIN_BUNDLE_ID' | 'APPLE_SIGNIN_SERVICES_ID'): string | null {
    const value = this.config.get(name, { infer: true });
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }
}
