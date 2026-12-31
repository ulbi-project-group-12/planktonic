import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OutboxService } from '../../core/outbox/outbox.service.js';
import type { Env } from '../../core/config/env.js';
import { AccessService } from '../../core/access/access.service.js';
import { withDeadlockRetry } from '../../core/prisma/deadlock.js';
import type { Prisma } from '../../generated/prisma/client.js';
import {
  generationVoiceIdentity,
  legacyVoiceIdentity,
  voiceProtocolVersion,
} from './voice-identity.js';
import {
  VoiceRevocationRepository,
  type VoiceRevocationRow,
  revocationGenerationKey,
} from './voice-revocation.repository.js';
import { VoiceRoomsService } from './voice-rooms.service.js';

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
 *
 * While voice is off (LIVEKIT_* empty) nothing is recorded or executed, but `rotate` still runs, so
 * generations stay monotonic and voice can be switched on later (ADR-0010 §10).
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

  /** False while LIVEKIT_* is empty (`VoiceRoomsService.enabled`). */
  get enabled(): boolean {
    return this.rooms.enabled;
  }

  /**
   * Records nothing while voice is off: no token can be issued then, and nothing could finish the
   * row. Otherwise records one revocation per affected channel at the state's current generation,
   * deduplicated against OTHER PENDING rows only (partial unique index on `WHERE completed_at IS NULL`).
   * Narrow removals followed by wider ones while the first revocation is still pending share its
   * pending row: it runs after both commits and its bare step re-checks locked access then.
   * A COMPLETED row is history only — after a re-grant that did NOT rotate generation (e.g. an old
   * API during rolling deploy), the next removal creates a fresh revocation + outbox row.
   * Pending rows are checked AFTER taking `FOR UPDATE` on state rows, and every `completed_at`
   * write holds the same state `FOR UPDATE` lock, so concurrent writers never race a completion.
   */
  async record(
    tx: Prisma.TransactionClient,
    target: VoiceMembershipTarget,
    { forced = false }: { forced?: boolean } = {},
  ): Promise<void> {
    if (!this.enabled) return;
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
    const fresh = states.filter(
      (state) => !pendingExisting.has(revocationGenerationKey(state.channelId, state.generation)),
    );
    if (forced && fresh.length < states.length) {
      await this.repository.forcePending(tx, userId, states);
    }
    if (fresh.length === 0) return;

    // Two inserts whatever the number of channels: a workspace removal records hundreds of rows
    // inside the membership transaction. The first half of the ids are the outbox rows' ids.
    const ids = await this.repository.mintIds(tx, fresh.length * 2);
    const rows = fresh.map((state, index) => {
      const jobId = ids[index];
      const id = ids[fresh.length + index];
      if (jobId === undefined || id === undefined) throw new Error('Too few ids were minted');
      return {
        id,
        channelId: state.channelId,
        userId,
        generation: state.generation,
        protocolVersion,
        jobId,
        forced,
      };
    });
    await this.outbox.addMany(
      tx,
      'voice.access_revoke_requested',
      rows.map(({ id, jobId }) => ({ id: jobId, payload: { revocationId: id } })),
    );
    await this.repository.insertRevocations(tx, rows);
  }

  /** Rotates generations when access is granted back to a user. */
  async rotate(tx: Prisma.TransactionClient, target: VoiceMembershipTarget): Promise<void> {
    await this.repository.rotateGenerations(tx, target.channelIds, target.userId.toLowerCase());
  }

  /**
   * The account was closed or signed out everywhere (UL-565): a forced `record` for every channel the
   * user could be on a call in. Call it last, with the user's row locked: token signing share-locks
   * that row, so no state appears after.
   */
  async recordEverywhere(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    const channelIds = await this.repository.listStateChannelIds(tx, userId);
    await this.record(tx, { channelIds, userId }, { forced: true });
  }

  /**
   * These sessions of the user have ended (UL-1098): a `record` for every channel whose current
   * generation is theirs. Call it last, in the transaction that revoked them and with the user's row
   * locked before that: token signing share-locks it, so a token signed first is seen here and one
   * asked for later is refused. A call of another session has a generation of its own, so neither
   * this nor a late or repeated job touches it. Nothing is rotated here: the next session to ask
   * for a token does that.
   */
  async recordSessions(
    tx: Prisma.TransactionClient,
    userId: string,
    sessionIds: readonly string[],
  ): Promise<void> {
    if (!this.enabled || sessionIds.length === 0) return;
    const channelIds = await this.repository.listSessionChannelIds(tx, userId, sessionIds);
    await this.record(tx, { channelIds, userId });
  }

  /**
   * The person may join again, after an unban or a sign-out: a revocation still in the queue does not
   * end a new call of a `generation` identity. After `recordEverywhere`, in the same transaction or a later one.
   */
  async rotateEverywhere(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    const channelIds = await this.repository.listStateChannelIds(tx, userId);
    await this.rotate(tx, { channelIds, userId });
  }

  /**
   * Executes one durable revocation idempotently. Never completes on a LiveKit or access-check
   * error: errors are rethrown to BullMQ and recovery also keeps the row pending without limit.
   * While voice is off the row is left pending and quiet; the recovery sweep of a worker with voice
   * on runs it again.
   */
  async execute(revocationId: string): Promise<'completed' | 'skipped'> {
    if (!this.enabled) return 'skipped';
    const row = await this.repository.findById(revocationId);
    // Missing row (optional chain yields undefined ≠ null) or already completed row: skip.
    if (row?.completedAt !== null) return 'skipped';

    // Both protocols first end the recorded generation's identity `v2:<user>:N`, with no lock held;
    // it is never issued again for `N+1`. For a protocol 1 row nobody normally has it (LiveKit
    // answers not_found), but the call shows that LiveKit answers: one that hangs fails here, not in
    // the bare step, where a re-add or another removal of this user would wait for the state lock.
    const cutoff = await this.repository.freshRevokeCutoff();
    await this.rooms.removeParticipant(
      row.channelId,
      generationVoiceIdentity(row.userId, row.generation),
      cutoff,
    );
    await this.completeBareUnderLock(row);
    return 'completed';
  }

  /**
   * The bare identity step, the same for both protocols, and `completed_at` in one transaction that
   * holds the voice state `FOR UPDATE`. The decision is made only on facts read under that lock:
   * - the user may read the channel now: skip, a bare session may be their new permitted call;
   * - unless the revocation is forced (UL-565): the memberships stayed and the call must end. A person
   *   who has joined again since, with a bare token, reconnects once;
   * - or the session that got the last token of this channel has ended (UL-1098). When a live one has
   *   asked for a token since, the bare call is taken to be its own and stays;
   * - otherwise remove the bare identity and hold the lock until `cutoff + margin`, also when the
   *   call fails.
   *
   * The generation plays no part. After a re-add and a second removal the user has no access, so
   * ending the bare session is right, and the second removal may have no row of its own: it is not
   * recorded while voice is off.
   */
  private async completeBareUnderLock(row: VoiceRevocationRow): Promise<void> {
    await withDeadlockRetry(() =>
      this.repository.withLockedBareRevocation(
        row.channelId,
        row.userId,
        row.id,
        async (tx, facts, cutoff, mustEnd) => {
          if (!mustEnd && this.access.canReadChannelFacts(facts)) return;
          try {
            await this.rooms.removeParticipant(
              row.channelId,
              legacyVoiceIdentity(row.userId),
              cutoff,
            );
          } catch (error) {
            // LiveKit may have applied the cutoff before the call failed, so a token signed before
            // it could be refused: hold the lock until it has passed, as after a success. A call
            // that ran into its 3 s limit is past it already and waits for nothing.
            await this.repository.waitForBareCutoff(tx, cutoff).catch(() => undefined);
            throw error;
          }
          await this.repository.waitForBareCutoff(tx, cutoff);
        },
      ),
    );
  }
}
