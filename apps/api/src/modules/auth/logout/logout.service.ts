import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { z } from 'zod';
import type { Env } from '../../../core/config/env.js';
import { SessionSockets } from '../../../core/realtime/session-sockets.js';
import { SessionRepository } from '../session/session.repository.js';
import { apiError } from '../../../core/errors/api-error.js';

const refreshClaims = z.object({ sub: z.uuid(), sid: z.uuid(), exp: z.int().positive() });

@Injectable()
export class LogoutService {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService<Env>,
    private readonly sessions: SessionRepository,
    // From the global RealtimeModule; absent only in auth tests that build AuthModule alone.
    @Optional() private readonly sockets?: SessionSockets,
  ) {}

  async logout(refreshToken: string | undefined): Promise<void> {
    if (!refreshToken) return;
    const secret = this.config.get('JWT_REFRESH_SECRET', { infer: true });
    if (!secret) throw apiError(503, 'service.unavailable', { message: 'Logout is unavailable' });

    let payload: unknown;
    try {
      payload = await this.jwt.verifyAsync(refreshToken, { secret, algorithms: ['HS256'] });
    } catch {
      return;
    }

    const claims = refreshClaims.safeParse(payload);
    if (!claims.success) return;
    // Any refresh token this server signed for the session ends it, the current one or one
    // already replaced by a rotation: POST /auth/refresh ends the session on a replaced token
    // too, so comparing the hash here would protect nothing and would only leave the session
    // (and its access token) alive after the user asked to leave.
    const revoked = await this.sessions.revokeOwned(claims.data.sid, claims.data.sub, new Date());
    // The session's sockets end too, on every device, and their reconnect is refused (ADR-0006).
    if (revoked.count > 0) this.sockets?.disconnectSession(claims.data.sid);
  }
}
