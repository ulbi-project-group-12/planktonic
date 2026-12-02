import { Injectable, Optional } from '@nestjs/common';
import { SessionRevocationStore } from './session/session-revocation.store.js';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { z } from 'zod';
import type { Env } from '../../core/config/env.js';
import { AuthRepository } from './auth.repository.js';
import type { AuthenticatedUser } from './auth.request.js';
import { SessionRepository } from './session/session.repository.js';

const accessTokenClaims = z.object({
  sub: z.uuid(),
  sid: z.uuid(),
  exp: z.int().positive(),
});

/** Who an accepted access token belongs to, and the device session it was issued for. */
export interface VerifiedAccess {
  user: AuthenticatedUser;
  sessionId: string;
}

/**
 * The one check of an access token, shared by REST (`AuthGuard`) and the socket handshake
 * (`RealtimeGateway`), so both transports accept exactly the same tokens: a valid HS256 signature
 * and expiry, a session that is neither revoked nor expired, and an account that is not
 * deactivated.
 */
@Injectable()
export class AccessTokenVerifier {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService<Env>,
    private readonly repository: AuthRepository,
    private readonly sessionRepository: SessionRepository,
    @Optional() private readonly revocationStore?: SessionRevocationStore,
  ) {}

  async verify(token: string | undefined): Promise<VerifiedAccess | null> {
    const secret = this.config.get('JWT_ACCESS_SECRET', { infer: true });
    if (!token || !secret) return null;

    let payload: unknown;
    try {
      payload = await this.jwt.verifyAsync(token, { secret, algorithms: ['HS256'] });
    } catch {
      return null;
    }

    const claims = accessTokenClaims.safeParse(payload);
    if (!claims.success) return null;

    if (this.revocationStore && (await this.revocationStore.isRevoked(claims.data.sid))) {
      return null;
    }

    const session = await this.sessionRepository.findActiveById(claims.data.sid);
    if (session?.userId !== claims.data.sub) return null;

    const user = await this.repository.findActiveById(claims.data.sub);
    if (!user) return null;

    const { id, name, email, tz, locale } = user;
    return { user: { id, name, email, tz, locale }, sessionId: session.id };
  }
}
