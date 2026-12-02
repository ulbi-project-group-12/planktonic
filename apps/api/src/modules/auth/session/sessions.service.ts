import { Injectable, Optional } from '@nestjs/common';
import type {
  AuthSessionsResponse,
  RevokeAuthSessionResponse,
  RevokeOtherAuthSessionsResponse,
} from '@app/contracts';
import { apiError } from '../../../core/errors/api-error.js';
import { SessionSockets } from '../../../core/realtime/session-sockets.js';
import { SessionRepository } from './session.repository.js';
import { SessionRevocationStore } from './session-revocation.store.js';

@Injectable()
export class SessionsService {
  constructor(
    private readonly sessions: SessionRepository,
    @Optional() private readonly revocationStore?: SessionRevocationStore,
    @Optional() private readonly sockets?: SessionSockets,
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
    if (targetSessionId === currentSessionId) {
      throw apiError(400, 'request.invalid', {
        message: 'Current session cannot be revoked here; use sign out instead',
      });
    }

    const revoked = await this.sessions.revokeOwned(targetSessionId, userId, new Date());
    if (revoked.count === 0) {
      throw apiError(404, 'auth.session_not_found');
    }

    await this.revocationStore?.markRevoked([targetSessionId]);
    this.sockets?.disconnectSession(targetSessionId);
    return {};
  }

  async revokeOthers(
    userId: string,
    currentSessionId: string,
  ): Promise<RevokeOtherAuthSessionsResponse> {
    const revokedIds = await this.sessions.revokeOtherOwned(userId, currentSessionId, new Date());
    if (revokedIds.length > 0) {
      await this.revocationStore?.markRevoked(revokedIds);
      for (const sid of revokedIds) {
        this.sockets?.disconnectSession(sid);
      }
    }
    return { revokedCount: revokedIds.length };
  }
}
