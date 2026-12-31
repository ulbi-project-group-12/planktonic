import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { VOICE_TOKEN_TTL_SECONDS } from '@app/contracts';
import { OutboxService } from '../../core/outbox/outbox.service.js';
import type { Env } from '../../core/config/env.js';
import { AccessService } from '../../core/access/access.service.js';
import { withDeadlockRetry } from '../../core/prisma/deadlock.js';
import type { Prisma } from '../../generated/prisma/client.js';
import {
  generationVoiceIdentity,
  legacyVoiceIdentity,
  VOICE_GENERATION_ATTRIBUTE,
  voiceProtocolVersion,
} from './voice-identity.js';
import {
  VoiceRevocationRepository,
  type VoiceRevocationRow,
  type VoiceSessionGeneration,
  revocationGenerationKey,
} from './voice-revocation.repository.js';
import { VoiceRoomsService } from './voice-rooms.service.js';

const SECOND = 1000;

/**
 * How long an ended session's bare call is looked for again (UL-1098), counted from the first look that
 * saw the participant connected now. LiveKit signs a new token of 10 minutes on every connect and every
 * 5 minutes. A connect replaces the participant, so while it is the same one the ended session has got
 * no new token, and after this time its last one has expired (a minute of clock tolerance included).
 */
export const VOICE_WATCH_EXPIRED_MS = (VOICE_TOKEN_TTL_SECONDS + 60) * SECOND;
/**
 * The whole watch, however often the participant changes. Then the identity and all its tokens are
 * removed, so the row closes safely; a live call is dropped once and can join again. Longer than calls
 * last, so that a poor connection does not cost anybody their call: a watch ends by itself soon after
 * the connection has settled or the person has left.
 */
export const VOICE_WATCH_MAX_MS = 12 * 60 * 60 * SECOND;

/** What the looks have seen so far; times in ms. The processor keeps it between them. */
export interface VoiceWatch {
  /** The first look. */
  began: number;
  /** The first look that saw what every look since has seen. */
  since: number;
  /** LiveKit's id of the connected participant, new with every join; `null` when nobody was there. */
  seen: string | null;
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
    const states = await this.repository.lockStatesForRecord(tx, target.channelIds, userId);
    await this.insertMissing(tx, userId, states, forced);
  }

  /** The caller holds the state locks of these channels. */
  private async insertMissing(
    tx: Prisma.TransactionClient,
    userId: string,
    states: readonly VoiceSessionGeneration[],
    forced: boolean,
  ): Promise<void> {
    if (states.length === 0) return;
    const protocolVersion = voiceProtocolVersion(
      this.config.get('VOICE_ACCESS_PROTOCOL', { infer: true }),
    );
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
    // The job of a watched one may be postponed (UL-1098): another job looks right after the commit, so
    // a call that has to end now does not wait. It takes the state lock like any look, so it runs after
    // one that is under way and has read the state from before this transaction.
    const watched = states.flatMap(({ channelId, generation }) => {
      const pending = pendingExisting.get(revocationGenerationKey(channelId, generation));
      return pending?.watched ? [pending.id] : [];
    });
    if (watched.length > 0) {
      const jobIds = await this.repository.mintIds(tx, watched.length);
      await this.outbox.addMany(
        tx,
        'voice.access_revoke_requested',
        watched.flatMap((revocationId, index) => {
          const id = jobIds[index];
          return id === undefined ? [] : [{ id, payload: { revocationId, once: true as const } }];
        }),
      );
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
        sessionId: state.sessionId,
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
   * These sessions of the user have ended (UL-1098): a revocation in every channel where one of them
   * ever got a token, for its newest generation there. Which session is connected is only known to
   * LiveKit, so the worker decides (`completeBareUnderLock`). Call it last, in the transaction that
   * revoked them and with the user's row locked before that: token signing share-locks it, so a token
   * signed first is seen here and one asked for later is refused. Nothing is rotated here: the next
   * session to ask for a token does that.
   */
  async recordSessions(
    tx: Prisma.TransactionClient,
    userId: string,
    sessionIds: readonly string[],
  ): Promise<void> {
    if (!this.enabled || sessionIds.length === 0) return;
    const user = userId.toLowerCase();
    const ended = await this.repository.listSessionGenerations(tx, user, sessionIds);
    if (ended.length === 0) return;
    await this.repository.lockStatesForRecord(
      tx,
      ended.map(({ channelId }) => channelId),
      user,
    );
    await this.insertMissing(tx, user, ended, false);
  }

  /**
   * Every session of the user has ended (UL-1098), so every call ends, one of an unknown session
   * included, and a new sign-in starts with a new generation. Under the same locks as `recordSessions`.
   */
  async recordAllSessions(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    await this.recordEverywhere(tx, userId);
    await this.rotateEverywhere(tx, userId);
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
   *
   * A `VoiceWatch` leaves the row open: run it again soon, with that watch.
   */
  async execute(
    revocationId: string,
    watch?: VoiceWatch,
  ): Promise<'completed' | 'skipped' | VoiceWatch> {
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
    return this.completeBareUnderLock(row, watch);
  }

  /**
   * The bare identity step, the same for both protocols, and `completed_at` in one transaction that
   * holds the voice state `FOR UPDATE`. The decision is made only on facts read under that lock:
   * - the user may not read the channel: the call ends;
   * - the revocation is forced (UL-565): the memberships stayed and the call ends all the same. A person
   *   who has joined again since, with a bare token, reconnects once;
   * - a session of the person has ended (UL-1098): `lookForEndedCall` asks LiveKit who is connected;
   * - otherwise skip, a bare session may be their new permitted call.
   * Ending it means removing the bare identity and holding the lock until `cutoff + margin`, also when
   * the call fails.
   *
   * For the first two the generation plays no part. After a re-add and a second removal the user has no
   * access, so ending the bare session is right, and the second removal may have no row of its own: it
   * is not recorded while voice is off.
   */
  private async completeBareUnderLock(
    row: VoiceRevocationRow,
    watch: VoiceWatch | undefined,
  ): Promise<'completed' | VoiceWatch> {
    let next: VoiceWatch | undefined;
    const outcome = await withDeadlockRetry(() =>
      this.repository.withLockedBareRevocation(
        row.channelId,
        row.userId,
        row.id,
        async (tx, facts, lockedCutoff, { forced, sessionEnded, liveSession }) => {
          let cutoff = lockedCutoff;
          if (!forced && this.access.canReadChannelFacts(facts)) {
            if (!sessionEnded) return 'done';
            const verdict = await this.lookForEndedCall(tx, row, liveSession, watch);
            if (verdict === 'done') return verdict;
            if (verdict !== 'end') {
              next = verdict;
              return 'watching';
            }
            // LiveKit renews a token when its owner connects, which may be after the first cutoff.
            cutoff = await this.repository.freshRevokeCutoff(tx);
          }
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
          return 'done';
        },
      ),
    );
    return outcome === 'watching' && next !== undefined ? next : 'completed';
  }

  /**
   * All sessions of a person share the bare identity, so who is connected decides, not who asked for a
   * token last (UL-1098). `end` when it is not known to be a session that is still live: an ended one,
   * or a call from before the tokens carried their generation. Removing it also revokes every token of
   * the identity. When a live session is connected, or could be about to, the ended one may still have a
   * token that LiveKit accepts: a `VoiceWatch` until that is over.
   *
   * The ended session may have come and gone between two looks, with a new token. Next to a live call
   * that shows as another participant, and the watch starts again. In an empty room it does not show, so
   * there the watch ends with a removal, which refuses every token signed so far.
   */
  private async lookForEndedCall(
    tx: Prisma.TransactionClient,
    row: VoiceRevocationRow,
    liveSession: boolean,
    watch: VoiceWatch | undefined,
  ): Promise<'end' | 'done' | VoiceWatch> {
    const identity = legacyVoiceIdentity(row.userId);
    const connected = await this.rooms.findParticipant(row.channelId, identity);
    // Read after the look: what it saw is at least this old.
    const now = Date.now();
    const seen = connected?.sid ?? null;
    const next = watch?.seen === seen ? watch : { began: watch?.began ?? now, since: now, seen };
    const unchangedMs = now - next.since;
    const tooLong = now - next.began >= VOICE_WATCH_MAX_MS;
    if (connected === null) {
      if (!liveSession) return 'end';
      // Under `generation` nobody gets a bare token: there is nothing to wait for.
      if (row.protocolVersion !== 1) return 'done';
      return tooLong || unchangedMs >= VOICE_WATCH_EXPIRED_MS ? 'end' : next;
    }
    const generation = connected.attributes[VOICE_GENERATION_ATTRIBUTE];
    const live =
      generation !== undefined &&
      (await this.repository.isGenerationLive(tx, row.channelId, row.userId, generation));
    if (!live) return 'end';
    if (unchangedMs >= VOICE_WATCH_EXPIRED_MS) return 'done';
    if (tooLong) return 'end';
    // Best effort: older tokens are usually refused a minute from now. LiveKit answers with success also
    // when it could not store that, so the answer never shortens the watch.
    if (connected.permission !== undefined) {
      await this.rooms
        .revokeOlderTokens(row.channelId, identity, connected.permission)
        .catch(() => undefined);
    }
    return next;
  }
}
