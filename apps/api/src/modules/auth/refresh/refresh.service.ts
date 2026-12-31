import { createHash, randomUUID } from 'node:crypto';
import { Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { Env } from '../../../core/config/env.js';
import { AuthRepository } from '../auth.repository.js';
import { SessionSockets } from '../../../core/realtime/session-sockets.js';
import { VoiceRevocationService } from '../../voice/voice-revocation.service.js';
import { SessionClient } from '../session/session-client.js';
import { SessionRepository } from '../session/session.repository.js';
import { apiError } from '../../../core/errors/api-error.js';
import { SettingsService } from '../../../core/settings/settings.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long a native app may repeat the refresh whose response it lost (UL-492, docs/adr/0008).
 * Long enough for a mobile retry after a dropped connection, short enough that a token copied off
 * the device is of little use once the app has moved on. Web sessions get no window.
 */
export const REFRESH_RETRY_GRACE_SECONDS = 30;

export interface RefreshResult {
  accessToken: string;
  refreshToken: string;
  sessionId: string;
  /** Who the session was issued to: decides cookie or body for the new token. */
  client: SessionClient;
}

@Injectable()
export class RefreshService {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService<Env>,
    private readonly sessionRepository: SessionRepository,
    private readonly authRepository: AuthRepository,
    private readonly settings: SettingsService,
    // From the global RealtimeModule; absent only in auth tests that build AuthModule alone.
    @Optional() private readonly sockets?: SessionSockets,
    // From the global VoiceModule; absent only in auth tests that build AuthModule alone.
    @Optional() private readonly voice?: VoiceRevocationService,
  ) {}

  /**
   * `fromBody`: the token came in the request body (a native app, `X-Client`), not the cookie. A
   * session is refreshed only through the channel it was issued for: a web token never moves to
   * the body, where the new one would no longer be httpOnly, and a native token never turns into
   * a cookie. A mismatch is a plain 401 and ends nothing, it is not proof of theft.
   */
  async refresh(refreshToken: string | undefined, fromBody = false): Promise<RefreshResult> {
    const accessSecret = this.config.get('JWT_ACCESS_SECRET', { infer: true });
    const refreshSecret = this.config.get('JWT_REFRESH_SECRET', { infer: true });
    if (!accessSecret || !refreshSecret) {
      throw apiError(503, 'service.unavailable', { message: 'Refresh is unavailable' });
    }

    if (!refreshToken) {
      throw new UnauthorizedException();
    }

    let payload: { sub: string; sid: string; jti?: string; exp?: number };
    try {
      payload = await this.jwt.verifyAsync(refreshToken, {
        secret: refreshSecret,
        algorithms: ['HS256'],
      });
    } catch {
      throw new UnauthorizedException();
    }

    if (!payload.sub || !payload.sid) {
      throw new UnauthorizedException();
    }

    const session = await this.sessionRepository.findActiveByIdWithUser(payload.sid);
    if (session?.userId !== payload.sub) {
      // A token of a session already revoked for this user (reuse detected earlier, or a logout)
      // repeats the socket cleanup: the request that revoked it may have died before its
      // disconnect, or the cross-replica disconnect may have failed. Cleanup only: a revoked
      // session already receives no channel events (ADR-0006, amendment).
      if (await this.sessionRepository.isRevokedOwned(payload.sid, payload.sub)) {
        this.sockets?.disconnectSession(payload.sid);
      }
      throw new UnauthorizedException();
    }

    if (fromBody !== (session.client !== SessionClient.WEB)) {
      throw new UnauthorizedException();
    }

    const user = await this.authRepository.findActiveById(payload.sub);
    if (!user) {
      throw new UnauthorizedException();
    }

    const refreshTokenHash = createHash('sha256').update(refreshToken).digest('hex');
    const now = new Date();
    // The current token rotates. A native session may also present the token the last rotation
    // replaced, within REFRESH_RETRY_GRACE_SECONDS (a response lost on the network); anything
    // else is a token of this session that was already used, which ends the whole session.
    const inGrace =
      session.client !== SessionClient.WEB &&
      session.previousRefreshTokenHash === refreshTokenHash &&
      session.refreshRotatedAt !== null &&
      now.getTime() - session.refreshRotatedAt.getTime() <= REFRESH_RETRY_GRACE_SECONDS * 1000;
    if (session.refreshTokenHash !== refreshTokenHash && !inGrace) {
      await this.revoke(session, now);
      throw new UnauthorizedException();
    }

    const jti = randomUUID();
    // The end of the new token and of the session row alike: the session lives this long since its
    // last use (UL-874). A lowered setting shortens both, so no row outlives its only token and
    // keeps getting pushes for a device that can no longer sign in.
    const expiresAt = new Date(
      now.getTime() + this.settings.get('session.refresh_ttl_days') * DAY_MS,
    );
    const newRefreshToken = await this.jwt.signAsync(
      { sub: session.userId, sid: session.id, jti, exp: Math.floor(expiresAt.getTime() / 1000) },
      { secret: refreshSecret, algorithm: 'HS256' },
    );
    const newRefreshTokenHash = createHash('sha256').update(newRefreshToken).digest('hex');

    // The rotation's own time, taken after signing and right before the statements: it starts the
    // next retry window, so it must not lag behind the moment the token is really replaced.
    const rotatedAt = new Date();
    const graceStart = new Date(rotatedAt.getTime() - REFRESH_RETRY_GRACE_SECONDS * 1000);
    const rotated =
      (await this.sessionRepository.rotateRefreshToken(
        session.id,
        refreshTokenHash,
        newRefreshTokenHash,
        rotatedAt,
        expiresAt,
      )) ||
      // A native session whose concurrent request rotated this token a moment ago lands here too,
      // which is the same lost-response case. The statement re-checks every condition itself.
      (session.client !== SessionClient.WEB &&
        (await this.sessionRepository.rotateWithinGrace(
          session.id,
          refreshTokenHash,
          newRefreshTokenHash,
          rotatedAt,
          graceStart,
          expiresAt,
        )));
    if (!rotated) {
      // A concurrent request already consumed this token (web), or the window closed or was
      // already used: reuse.
      await this.revoke(session, rotatedAt);
      throw new UnauthorizedException();
    }

    const accessToken = await this.jwt.signAsync(
      { sub: session.userId, sid: session.id },
      { secret: accessSecret, algorithm: 'HS256', expiresIn: '15m' },
    );

    return {
      accessToken,
      refreshToken: newRefreshToken,
      sessionId: session.id,
      client: session.client,
    };
  }

  /**
   * Reuse of a refresh token ends the session, its open sockets (ADR-0006) and call (UL-1098)
   * included. The sockets are disconnected even when a concurrent request revoked the session
   * first: that request may not have got as far as its own disconnect.
   */
  private async revoke({ id, userId }: { id: string; userId: string }, now: Date): Promise<void> {
    await this.sessionRepository.revokeOwned(id, userId, now, (tx, ids) =>
      this.voice?.recordSessions(tx, userId, ids),
    );
    this.sockets?.disconnectSession(id);
  }
}
