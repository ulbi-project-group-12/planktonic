import { Injectable } from '@nestjs/common';
import { apiError } from '../../core/errors/api-error.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { VoiceRevocationRepository, type VoiceAccessFacts } from './voice-revocation.repository.js';

@Injectable()
export class VoiceRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly voiceStates: VoiceRevocationRepository,
  ) {}

  /**
   * Runs `check` and then `sign` inside one transaction that serializes token signing with access
   * removal, re-adding and bare revocation (UL-767, ADR-0010 §4). Lock order: channel →
   * `workspace_members` / active `users` → `project_members` → `channel_members` →
   * `voice_access_states`, all `FOR SHARE` but the last, which is `FOR UPDATE`. A removal either
   * waits until after signing (and then revokes the signed token) or commits first (and the
   * memberships read here deny signing).
   *
   * `check` throws for a caller who gets no token, BEFORE the voice state is locked. The worker may
   * hold that state while it waits for LiveKit, and a refused caller queueing behind it would keep
   * the channel row locked and stop everyone from sending there.
   *
   * The session is read again after the lock on the user (UL-565), 401 when it has ended: a sign-out
   * everywhere holds that lock while it revokes the sessions and rotates the generation, and a request
   * that passed the guard before it must not get a token of the new generation.
   *
   * A generation belongs to one session (UL-1098). When another session of the user holds the current
   * one, `endReplaced` queues the end of its call and tokens and this session gets the next
   * generation: a person is in a room from one device at a time, the last one to join.
   *
   * Returns `null` when no channel of that id exists under `slug`.
   */
  async withTokenAccess<T>(
    slug: string,
    channelId: string,
    { userId, sessionId }: { userId: string; sessionId: string },
    check: (facts: VoiceAccessFacts) => void,
    endReplaced: (tx: Prisma.TransactionClient, channelId: string) => Promise<void>,
    sign: (facts: VoiceAccessFacts, generation: bigint) => Promise<T>,
  ): Promise<T | null> {
    return this.prisma.$transaction(async (tx) => {
      const facts = await this.voiceStates.lockAccessFactsForSigning(tx, slug, channelId, userId);
      if (facts === null) return null;
      check(facts);
      // A statement of its own: READ COMMITTED shows it what was committed while the lock was awaited.
      const live = await tx.$queryRaw<unknown[]>`
        SELECT 1 AS live FROM sessions
        WHERE id = ${sessionId}::uuid AND user_id = ${userId}::uuid
          AND revoked_at IS NULL AND expires_at > clock_timestamp()`;
      if (live.length === 0) throw apiError(401, 'auth.unauthorized');
      const channel = facts.channel.id;
      const state = await this.voiceStates.lockStateForSigning(tx, channel, userId);
      if (state.sessionId === sessionId.toLowerCase()) return sign(facts, state.generation);
      if (state.sessionId !== null) await endReplaced(tx, channel);
      return sign(
        facts,
        await this.voiceStates.assignSession(tx, channel, userId, sessionId.toLowerCase()),
      );
    });
  }
}
