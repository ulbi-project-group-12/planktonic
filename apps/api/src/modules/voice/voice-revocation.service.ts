import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OutboxService } from '../../core/outbox/outbox.service.js';
import type { Env } from '../../core/config/env.js';
import { AccessService, type ChannelAccessFacts } from '../../core/access/access.service.js';
import { withDeadlockRetry } from '../../core/prisma/deadlock.js';
import type { Prisma } from '../../generated/prisma/client.js';
import {
  generationVoiceIdentity,
  legacyVoiceIdentity,
  voiceProtocolVersion,
} from './voice-identity.js';
import {
  VoiceRevocationRepository,
  type LockedVoiceFacts,
  type VoiceRevocationRow,
  revocationGenerationKey,
} from './voice-revocation.repository.js';
import { VoiceRoomsService } from './voice-rooms.service.js';

function aclFacts(locked: LockedVoiceFacts): ChannelAccessFacts {
  return {
    channel: locked.channel,
    workspaceRole: locked.workspaceRole,
    projectRole: locked.projectRole,
    channelRole: locked.channelRole,
  };
}

export interface VoiceMembershipTarget {
  channelIds: readonly string[];
  userId: string;
}

/**
 * Durable voice access revocation rules (UL-767, ADR-0010):
 * - `record` and `rotate` run inside the membership transaction (`tx`) so revocation rows and their
 *   outbox rows commit or roll back with the membership change;
 * - `execute` runs in the worker and confirms (`completedAt`) only after LiveKit removed the target
 *   identities (404 `not_found` counts as removed) and only for the recorded generation.
 */
@Injectable()
export class VoiceRevocationService {
  constructor(
    private readonly repository: VoiceRevocationRepository,
    private readonly outbox: OutboxService,
    private readonly config: ConfigService<Env>,
    private readonly rooms: VoiceRoomsService,
    private readonly access: AccessService,
  ) {}

  /**
   * Records one revocation per affected channel at the state's current generation, deduplicated
   * against OTHER PENDING rows only (partial unique index on `WHERE completed_at IS NULL`).
   * Narrow removals followed by wider ones while the first revocation is still pending share its
   * pending row: it runs after both commits and its bare step re-checks locked access then.
   * A COMPLETED row is history only — after a re-grant that did NOT rotate generation (e.g. an old
   * API during rolling deploy), the next removal creates a fresh revocation + outbox row.
   * Pending rows are checked AFTER taking `FOR UPDATE` on state rows, and every `completed_at`
   * write holds the same state `FOR UPDATE` lock, so concurrent writers never race a completion.
   */
  async record(tx: Prisma.TransactionClient, target: VoiceMembershipTarget): Promise<void> {
    const userId = target.userId.toLowerCase();
    const protocolVersion = voiceProtocolVersion(
      this.config.get('VOICE_ACCESS_PROTOCOL', { infer: true }),
    );
    const states = await this.repository.lockStatesForRecord(tx, target.channelIds, userId);
    if (states.length === 0) return;
    const pendingExisting = await this.repository.listPendingRevocationGenerations(
      tx,
      userId,
      states.map((state) => state.channelId),
    );
    for (const state of states) {
      if (pendingExisting.has(revocationGenerationKey(state.channelId, state.generation))) {
        continue;
      }
      const revocationId = await this.repository.mintRevocationId(tx);
      const { id: outboxId } = await this.outbox.add(tx, 'voice.access_revoke_requested', {
        revocationId,
      });
      await this.repository.insertRevocation(tx, {
        id: revocationId,
        channelId: state.channelId,
        userId,
        generation: state.generation,
        protocolVersion,
        jobId: outboxId,
      });
    }
  }

  /** Rotates generations when access is granted back to a user. */
  async rotate(tx: Prisma.TransactionClient, target: VoiceMembershipTarget): Promise<void> {
    await this.repository.rotateGenerations(tx, target.channelIds, target.userId.toLowerCase());
  }

  /**
   * Executes one durable revocation idempotently. Never completes on a LiveKit or access-check
   * error: errors are rethrown to BullMQ and recovery also keeps the row pending without limit.
   */
  async execute(revocationId: string): Promise<'completed' | 'skipped'> {
    const row = await this.repository.findById(revocationId);
    // Missing row (optional chain yields undefined ≠ null) or already completed row: skip.
    if (row?.completedAt !== null) return 'skipped';

    if (row.protocolVersion === 1) {
      // v1 has ONLY the bare identity to remove (no generation identity to revoke outside lock).
      await this.completeBareUnderLock(row, true);
      return 'completed';
    }

    // v2: always removes ONLY the ended generation's identity `v2:<user>:N` — it is never
    // re-issued to a newer generation `N+1`.
    const cutoff = await this.repository.freshRevokeCutoff();
    await this.rooms.removeParticipant(
      row.channelId,
      generationVoiceIdentity(row.userId, row.generation),
      cutoff,
    );
    await this.completeBareUnderLock(row, false);
    return 'completed';
  }

  /**
   * Sets `completed_at` inside the lock-protected bare transaction. The skip-or-remove decision
   * is ALWAYS made on facts and `generation` read under the state `FOR UPDATE` lock — never from
   * an earlier external read:
   * - for v1 (`legacyBareOnly`) skip when locked `generation !== row.generation` (user re-added
   *   with rotate: generation N+1 has its own revocation row) OR `canReadChannelFacts` is true;
   * - for v2 skip only when `canReadChannelFacts` on locked facts is true.
   * Otherwise (user has no access; for v1 generation also unchanged) perform bare RPC + cutoff
   * hold until `cutoff + margin` via `waitForBareCutoff` under those same locks, then `completed_at`.
   */
  private async completeBareUnderLock(
    row: VoiceRevocationRow,
    legacyBareOnly: boolean,
  ): Promise<void> {
    await withDeadlockRetry(() =>
      this.repository.withLockedBareRevocation(
        row.channelId,
        row.userId,
        row.id,
        async (tx, facts, cutoff) => {
          if (legacyBareOnly && facts.generation !== row.generation) return;
          if (this.access.canReadChannelFacts(aclFacts(facts))) return;
          await this.rooms.removeParticipant(
            row.channelId,
            legacyVoiceIdentity(row.userId),
            cutoff,
          );
          await this.repository.waitForBareCutoff(tx, cutoff);
        },
      ),
    );
  }
}
