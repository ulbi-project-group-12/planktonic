import { Injectable, Optional } from '@nestjs/common';
import type {
  AuthSessionsResponse,
  RevokeAuthSessionResponse,
  RevokeOtherAuthSessionsResponse,
} from '@app/contracts';
import { apiError } from '../../../core/errors/api-error.js';
import { SessionSockets } from '../../../core/realtime/session-sockets.js';
import { VoiceRevocationService } from '../../voice/voice-revocation.service.js';
import { SessionRepository } from './session.repository.js';

/**
 * The "Devices" screen: list and end the caller's own sessions (UL-157).
 *
 * For requests a revoke needs nothing beyond the `revoked_at` write: `AccessTokenVerifier` reads the
 * session row on every request and socket handshake, and refresh rotation only matches a live row,
 * so the ended session is refused on every replica from the commit on. Its open sockets are then
 * disconnected through the adapter, on every replica (ADR-0006). A voice call does not go through
 * the api: its end is queued in the transaction of the revoke (UL-1098, ADR-0010 §3).
 */
@Injectable()
export class SessionsService {
  constructor(
    private readonly sessions: SessionRepository,
    // From the global RealtimeModule; absent only in auth tests that build AuthModule alone.
    @Optional() private readonly sockets?: SessionSockets,
    // From the global VoiceModule; absent only in auth tests that build AuthModule alone.
    @Optional() private readonly voice?: VoiceRevocationService,
  ) {}

  async list(userId: string, currentSessionId: string): Promise<AuthSessionsResponse> {
    const rows = await this.sessions.findActiveByUserId(userId);
    return rows.map((row) => ({
      id: row.id,
      browser: row.browser,
      os: row.os,
      signedInAt: row.createdAt.toISOString(),
      lastActiveAt: row.lastUsedAt.toISOString(),
      isCurrent: row.id === currentSessionId,
    }));
  }

  async revokeOne(
    userId: string,
    targetSessionId: string,
    currentSessionId: string,
  ): Promise<RevokeAuthSessionResponse> {
    // Postgres matches a uuid in any letter case, so the comparison must too.
    if (targetSessionId.toLowerCase() === currentSessionId.toLowerCase()) {
      throw apiError(400, 'request.invalid', {
        message: 'Current session cannot be revoked here; use sign out instead',
      });
    }

    const revoked = await this.sessions.revokeOwned(
      targetSessionId,
      userId,
      new Date(),
      (tx, ids) => this.voice?.recordSessions(tx, userId, ids),
    );
    if (revoked.count > 0) {
      this.sockets?.disconnectSession(targetSessionId);
      return {};
    }

    // Already ended: a repeated request (the answer to the first one was lost, or it died between
    // the revoke and the disconnect) must still drop the sockets. A foreign or unknown id gets the
    // same 404 and touches nothing.
    if (await this.sessions.isRevokedOwned(targetSessionId, userId)) {
      this.sockets?.disconnectSession(targetSessionId);
    }
    throw apiError(404, 'auth.session_not_found');
  }

  async revokeOthers(
    userId: string,
    currentSessionId: string,
  ): Promise<RevokeOtherAuthSessionsResponse> {
    const now = new Date();
    const revokedIds = await this.sessions.revokeOtherOwned(
      userId,
      currentSessionId,
      now,
      (tx, ids) => this.voice?.recordSessions(tx, userId, ids),
    );
    // Also every other session ended earlier and not yet expired: if a previous call died between
    // its commit and the disconnects, a repeated call must still drop those sockets (as revokeOne
    // and logout do). Disconnecting a session with no sockets left is a no-op.
    const ended = await this.sessions.findRevokedUnexpiredOwnedIds(userId, currentSessionId, now);
    for (const sid of new Set([...revokedIds, ...ended])) {
      this.sockets?.disconnectSession(sid);
    }
    return { revokedCount: revokedIds.length };
  }
}
