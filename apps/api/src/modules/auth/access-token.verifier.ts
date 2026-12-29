import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { z } from 'zod';
import type { ImpersonationActor } from '../../core/access/actor-context.js';
import type { Env } from '../../core/config/env.js';
import { SettingsService } from '../../core/settings/settings.service.js';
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
  /** Set for an impersonation session (UL-550): who really acts. */
  impersonation: ImpersonationActor | null;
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
    private readonly sessionRepository: SessionRepository,
    private readonly settings: SettingsService,
  ) {}

  /**
   * `null` when the token is missing or not acceptable. A database failure is not a verdict on
   * the token: it rejects, so a caller never mistakes an outage for a signed-out user.
   */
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

    // Session and profile must come from one database snapshot: the first email-link sign-in
    // into a never-confirmed account verifies the address and revokes the earlier sessions in a
    // single transaction, so for those sessions the pair
    // "session active, address verified" never exists in the database. Two separate reads can
    // still assemble it — the session from before, the profile from after the proof — and would
    // admit a revoked session. The join reads both in one statement.
    const session = await this.sessionRepository.findActiveByIdWithUser(claims.data.sid);
    if (session?.userId !== claims.data.sub) return null;

    const user = session.user;
    if (user.deactivatedAt !== null) return null;

    // ADR-0007 §7.9: the switch (env, or the setting that can only turn it off) and everything the
    // impersonation hangs on are checked on every request and handshake; failing, it is a 401.
    let impersonation: ImpersonationActor | null = null;
    if (session.impersonation) {
      const { id, adminUserId, parentSessionId, live, endsAt } = session.impersonation;
      if (!live || !id || !parentSessionId || !this.settings.get('impersonation.enabled')) {
        return null;
      }
      impersonation = { id, adminUserId, parentSessionId, endsAt };
    }

    const { id, name, email, tz, locale, emailVerifiedAt } = user;
    return {
      user: { id, name, email, tz, locale, emailVerified: emailVerifiedAt !== null },
      sessionId: session.id,
      impersonation,
    };
  }
}
