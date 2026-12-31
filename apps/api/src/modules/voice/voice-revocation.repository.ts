import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import {
  type ChannelRole,
  type ChannelType,
  Prisma,
  type ProjectRole,
  type WsRole,
} from '../../generated/prisma/client.js';

export interface VoiceAccessStateRow {
  channelId: string;
  userId: string;
  generation: bigint;
}

/** The state as token signing reads it: whose tokens carry its generation. */
export interface VoiceSigningState {
  generation: bigint;
  sessionId: string | null;
}

/** A generation and the session its tokens were signed for, `null` when unknown (UL-1098). */
export interface VoiceSessionGeneration {
  channelId: string;
  generation: bigint;
  sessionId: string | null;
}

/** Why a bare call may have to end although its person can read the channel, read under the state lock. */
export interface VoiceRevocationReason {
  forced: boolean;
  /**
   * The session of the recorded generation, or the one that got the last token, has ended (UL-1098). One
   * whose row the retention has deleted counts as ended.
   */
  sessionEnded: boolean;
  /** A session that has not ended ever got a token here: it may be joining, or be back in a moment. */
  liveSession: boolean;
}

/** An open revocation as `record` finds it. */
export interface PendingGeneration {
  id: string;
  watched: boolean;
}

export interface VoiceRevocationRow {
  id: string;
  channelId: string;
  userId: string;
  generation: bigint;
  protocolVersion: number;
  jobId: string;
  createdAt: Date;
  completedAt: Date | null;
}

export interface PendingVoiceRevocation {
  id: string;
  jobId: string;
  createdAt: Date;
}

/** ACL facts of one `(channelId, userId)`, as `AccessService.canReadChannelFacts` takes them. */
export interface VoiceAccessFacts {
  channel: {
    id: string;
    type: ChannelType;
    workspaceId: string;
    projectId: string | null;
    archivedAt: Date | null;
  };
  workspaceRole: WsRole | null;
  projectRole: ProjectRole | null;
  channelRole: ChannelRole | null;
}

const revocationSelect = {
  id: true,
  channelId: true,
  userId: true,
  generation: true,
  protocolVersion: true,
  jobId: true,
  createdAt: true,
  completedAt: true,
} satisfies Prisma.VoiceRevocationSelect;

function normalizedIds(channelIds: readonly string[]): string[] {
  return [...new Set(channelIds.map((id) => id.toLowerCase()))].sort();
}

export function revocationGenerationKey(channelId: string, generation: bigint): string {
  return `${channelId.toLowerCase()}:${generation.toString(10)}`;
}

/**
 * A session has ended (UL-1098) that held the generation of revocation `r`, or that got the last token
 * of its state `st`. A session whose row the retention has deleted counts as ended.
 */
const SESSION_ENDED = Prisma.sql`EXISTS (
  SELECT 1 FROM unnest(ARRAY[r.session_id, st.session_id]) AS held (session_id)
  LEFT JOIN sessions s ON s.id = held.session_id
  WHERE held.session_id IS NOT NULL AND (s.id IS NULL OR s.revoked_at IS NOT NULL))`;

/** Fresh DB clock cutoff: end of the current second (`floor(epoch)+1`). */
async function queryCutoff(tx: Prisma.TransactionClient | PrismaService): Promise<bigint> {
  const [row] = await tx.$queryRaw<{ cutoff: bigint }[]>`
    SELECT floor(extract(epoch FROM clock_timestamp()))::bigint + 1 AS cutoff
  `;
  if (row === undefined) throw new Error('Database clock query returned no row');
  return row.cutoff;
}

/**
 * The only place with Prisma and SQL for voice access states and durable revocations (UL-767,
 * ADR-0010). Callers open the transaction; methods that write states accept `tx` so the state
 * change, the revocations and their outbox rows commit or roll back with the membership change.
 */
@Injectable()
export class VoiceRevocationRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The channels where the user has a voice state. Signing a token writes one, so these are all the
   * channels whose calls the user may be in.
   */
  async listStateChannelIds(tx: Prisma.TransactionClient, userId: string): Promise<string[]> {
    const states = await tx.voiceAccessState.findMany({
      where: { userId },
      select: { channelId: true },
    });
    return states.map(({ channelId }) => channelId);
  }

  /**
   * The newest generation each of the user's channels ever had for one of these sessions (UL-1098): the
   * current one, or one that another session has replaced since. The replaced session may still be the
   * one connected, however long ago that was.
   */
  async listSessionGenerations(
    tx: Prisma.TransactionClient,
    userId: string,
    sessionIds: readonly string[],
  ): Promise<VoiceSessionGeneration[]> {
    return tx.$queryRaw<VoiceSessionGeneration[]>`
      SELECT DISTINCT ON (g.channel_id)
             g.channel_id AS "channelId", g.generation, g.session_id::text AS "sessionId"
      FROM (
        SELECT channel_id, generation, session_id FROM voice_access_states
        WHERE user_id = ${userId}::uuid AND session_id = ANY(${[...sessionIds]}::uuid[])
        UNION ALL
        SELECT channel_id, generation, session_id FROM voice_access_revocations
        WHERE user_id = ${userId}::uuid AND session_id = ANY(${[...sessionIds]}::uuid[])
      ) g
      ORDER BY g.channel_id, g.generation DESC
    `;
  }

  /**
   * Whether the tokens of this generation were signed for a session that has not ended. False when no
   * session is known for it, or its row is gone. Under the state lock.
   */
  async isGenerationLive(
    tx: Prisma.TransactionClient,
    channelId: string,
    userId: string,
    generation: string,
  ): Promise<boolean> {
    const rows = await tx.$queryRaw<unknown[]>`
      SELECT 1 AS live FROM sessions s
      WHERE s.revoked_at IS NULL AND s.id IN (
        SELECT session_id FROM voice_access_states
        WHERE channel_id = ${channelId}::uuid AND user_id = ${userId}::uuid
          AND generation::text = ${generation}
        UNION ALL
        SELECT session_id FROM voice_access_revocations
        WHERE channel_id = ${channelId}::uuid AND user_id = ${userId}::uuid
          AND generation::text = ${generation} AND session_id IS NOT NULL)
      LIMIT 1`;
    return rows.length > 0;
  }

  /**
   * Ensures a state row exists for every channel and locks them `FOR UPDATE` in ascending
   * `channel_id` order. Must be called after channel and membership locks (lock order:
   * channel → memberships → voice_access_states). Also serializes all `record` writers, which
   * are the ONLY production writers of `voice_access_revocations`.
   */
  async lockStatesForRecord(
    tx: Prisma.TransactionClient,
    channelIds: readonly string[],
    userId: string,
  ): Promise<(VoiceAccessStateRow & VoiceSessionGeneration)[]> {
    const ids = normalizedIds(channelIds);
    const userIdLower = userId.toLowerCase();
    if (ids.length === 0) return [];
    await tx.$executeRaw`
      INSERT INTO voice_access_states (channel_id, user_id, generation)
      SELECT x.channel_id, ${userIdLower}::uuid, 1
      FROM unnest(${ids}::uuid[]) AS x(channel_id)
      ORDER BY 1
      ON CONFLICT (channel_id, user_id) DO NOTHING
    `;
    return tx.$queryRaw<(VoiceAccessStateRow & VoiceSessionGeneration)[]>`
      SELECT channel_id AS "channelId", user_id AS "userId", generation,
             session_id::text AS "sessionId"
      FROM voice_access_states
      WHERE user_id = ${userIdLower}::uuid AND channel_id = ANY(${ids}::uuid[])
      ORDER BY channel_id
      FOR UPDATE
    `;
  }

  /**
   * Reads ONLY PENDING (`completed_at IS NULL`) revocations for the user and channels. Must be
   * called AFTER `lockStatesForRecord` holds `FOR UPDATE` on the state rows. Every `completed_at`
   * write also runs under the same state `FOR UPDATE` lock (`withLockedBareRevocation`), and in
   * Postgres `READ COMMITTED` this new statement gets a fresh snapshot — so concurrent writers
   * and completions are both serialized by the state lock and never double-insert pending rows.
   *
   * By generation key; `watched`: the job may be postponed, looking for an ended session (UL-1098),
   * under either protocol: a legacy call may still be connected after the switch to `generation`.
   */
  async listPendingRevocationGenerations(
    tx: Prisma.TransactionClient,
    userId: string,
    channelIds: readonly string[],
  ): Promise<Map<string, PendingGeneration>> {
    const ids = normalizedIds(channelIds);
    if (ids.length === 0) return new Map();
    const rows = await tx.$queryRaw<
      (PendingGeneration & { channelId: string; generation: bigint })[]
    >`
      SELECT r.id::text AS id, r.channel_id AS "channelId", r.generation,
             ${SESSION_ENDED} AS watched
      FROM voice_access_revocations r
      JOIN voice_access_states st ON st.channel_id = r.channel_id AND st.user_id = r.user_id
      WHERE r.user_id = ${userId.toLowerCase()}::uuid AND r.channel_id = ANY(${ids}::uuid[])
        AND r.completed_at IS NULL
    `;
    return new Map(
      rows.map(({ id, watched, channelId, generation }) => [
        revocationGenerationKey(channelId, generation),
        { id, watched },
      ]),
    );
  }

  /**
   * Token signing only: reads channel and ACL membership facts under `FOR SHARE` in the canonical
   * lock order (channel → workspace/project/channel memberships). The voice state comes after them
   * (`lockStateForSigning`), and only for a caller whom these facts allow in.
   */
  async lockAccessFactsForSigning(
    tx: Prisma.TransactionClient,
    slug: string,
    channelId: string,
    userId: string,
  ): Promise<VoiceAccessFacts | null> {
    const channelIdLower = channelId.toLowerCase();
    const userIdLower = userId.toLowerCase();
    const [channel] = await tx.$queryRaw<
      {
        id: string;
        type: ChannelType;
        workspace_id: string;
        project_id: string | null;
        archived_at: Date | null;
      }[]
    >`
      SELECT c.id, c.type, c.workspace_id, c.project_id, c.archived_at
      FROM channels c
      JOIN workspaces w ON w.id = c.workspace_id
      WHERE c.id = ${channelIdLower}::uuid AND w.slug = ${slug}
      FOR SHARE OF c
    `;
    if (!channel) return null;

    const workspaceMembers = await tx.$queryRaw<{ role: WsRole }[]>`
      SELECT wm.role
      FROM workspace_members wm
      JOIN users u ON u.id = wm.user_id AND u.deactivated_at IS NULL
      WHERE wm.workspace_id = ${channel.workspace_id}::uuid AND wm.user_id = ${userIdLower}::uuid
      FOR SHARE OF wm, u
    `;
    const workspaceRole = workspaceMembers[0]?.role ?? null;

    let projectRole: ProjectRole | null = null;
    let channelRole: ChannelRole | null = null;
    if (workspaceRole !== null) {
      if (channel.project_id !== null) {
        const projectMembers = await tx.$queryRaw<{ role: ProjectRole }[]>`
          SELECT pm.role
          FROM project_members pm
          JOIN projects p ON p.id = pm.project_id
          WHERE pm.user_id = ${userIdLower}::uuid
            AND pm.project_id = ${channel.project_id}::uuid
            AND p.workspace_id = ${channel.workspace_id}::uuid
          FOR SHARE OF pm
        `;
        projectRole = projectMembers[0]?.role ?? null;
      }
      if (channel.type !== 'PUBLIC') {
        const channelMembers = await tx.$queryRaw<{ role: ChannelRole }[]>`
          SELECT cm.role
          FROM channel_members cm
          JOIN users u ON u.id = cm.user_id AND u.deactivated_at IS NULL
          WHERE cm.channel_id = ${channel.id}::uuid AND cm.user_id = ${userIdLower}::uuid
          FOR SHARE OF cm
        `;
        channelRole = channelMembers[0]?.role ?? null;
      }
    }

    return {
      channel: {
        id: channel.id,
        type: channel.type,
        workspaceId: channel.workspace_id,
        projectId: channel.project_id,
        archivedAt: channel.archived_at,
      },
      workspaceRole,
      projectRole,
      channelRole,
    };
  }

  /**
   * Ensures the state row and locks it `FOR UPDATE`, the last lock of token signing: it waits for a
   * bare removal in progress and holds off `record`, `rotate` and the worker until the token is
   * signed. Not `FOR SHARE`: another session of the user changes the row (`assignSession`), and two
   * share holders that both want to would deadlock. Only this person's own requests wait here.
   */
  async lockStateForSigning(
    tx: Prisma.TransactionClient,
    channelId: string,
    userId: string,
  ): Promise<VoiceSigningState> {
    const channelIdLower = channelId.toLowerCase();
    const userIdLower = userId.toLowerCase();
    await tx.$executeRaw`
      INSERT INTO voice_access_states (channel_id, user_id, generation)
      VALUES (${channelIdLower}::uuid, ${userIdLower}::uuid, 1)
      ON CONFLICT (channel_id, user_id) DO NOTHING
    `;
    const [state] = await tx.$queryRaw<VoiceSigningState[]>`
      SELECT generation, session_id::text AS "sessionId" FROM voice_access_states
      WHERE channel_id = ${channelIdLower}::uuid AND user_id = ${userIdLower}::uuid
      FOR UPDATE
    `;
    if (state === undefined) throw new Error('Voice access state missing after insert');
    return state;
  }

  /**
   * Gives the state to `sessionId` and returns the generation its tokens carry: the next one when
   * another session held it, so no two sessions ever share a generation; the same one when nobody
   * is known to. The caller holds the state lock (`lockStateForSigning`).
   */
  async assignSession(
    tx: Prisma.TransactionClient,
    channelId: string,
    userId: string,
    sessionId: string,
  ): Promise<bigint> {
    const [state] = await tx.$queryRaw<{ generation: bigint }[]>`
      UPDATE voice_access_states
      SET generation = generation + CASE WHEN session_id IS NULL THEN 0 ELSE 1 END,
          session_id = ${sessionId}::uuid
      WHERE channel_id = ${channelId}::uuid AND user_id = ${userId}::uuid
      RETURNING generation
    `;
    if (state === undefined) throw new Error('Voice access state missing under its lock');
    return state.generation;
  }

  /**
   * The same facts as `lockAccessFactsForSigning`, in one plain `SELECT` without any row lock. The
   * worker calls it while it holds the voice state `FOR UPDATE`; `READ COMMITTED` gives this
   * statement a snapshot taken after that lock was granted.
   */
  private async readAccessFacts(
    tx: Prisma.TransactionClient,
    channelId: string,
    userId: string,
  ): Promise<VoiceAccessFacts | null> {
    const [row] = await tx.$queryRaw<
      {
        id: string;
        type: ChannelType;
        workspaceId: string;
        projectId: string | null;
        archivedAt: Date | null;
        workspaceRole: WsRole | null;
        projectRole: ProjectRole | null;
        channelRole: ChannelRole | null;
      }[]
    >`
      SELECT c.id, c.type, c.workspace_id AS "workspaceId", c.project_id AS "projectId",
             c.archived_at AS "archivedAt", wm.role AS "workspaceRole",
             pm.role AS "projectRole", cm.role AS "channelRole"
      FROM channels c
      LEFT JOIN users u ON u.id = ${userId}::uuid AND u.deactivated_at IS NULL
      LEFT JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = u.id
      LEFT JOIN project_members pm ON pm.project_id = c.project_id AND pm.user_id = u.id
      LEFT JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = u.id
      WHERE c.id = ${channelId}::uuid
    `;
    if (row === undefined) return null;
    const { workspaceRole, projectRole, channelRole, ...channel } = row;
    return { channel, workspaceRole, projectRole, channelRole };
  }

  /**
   * Runs `run` while holding ONE row lock: the voice state `FOR UPDATE`. It passes `tx`, the access
   * facts read after that lock, a fresh DB clock cutoff, and why the bare call may have to end although
   * its person can read the channel. If `run` succeeds, sets `completed_at` in the same transaction,
   * then commits, unless `run` answers `watching`: then the row stays open and is run again. So
   * `record`, which dedups under the same lock, never races a half-finished completion.
   *
   * `run` waits for LiveKit, so nothing that other people's requests need may be locked here: the
   * channel row (every message send takes it) and the membership rows are read with a plain
   * `SELECT`. The state lock is enough: token signing, `record` and `rotate` take it for writing, all
   * as their LAST lock. This transaction waits for no other contended row once it holds the state, so
   * it cannot be part of a deadlock (ADR-0010 §4).
   */
  async withLockedBareRevocation(
    channelId: string,
    userId: string,
    revocationId: string,
    run: (
      tx: Prisma.TransactionClient,
      facts: VoiceAccessFacts,
      cutoff: bigint,
      reason: VoiceRevocationReason,
    ) => Promise<'done' | 'watching'>,
  ): Promise<'completed' | 'watching'> {
    return this.prisma.$transaction(
      async (tx) => {
        // The revocation's foreign key keeps the state row alive, so there is nothing to insert.
        await tx.$queryRaw`
          SELECT 1 AS locked FROM voice_access_states
          WHERE channel_id = ${channelId}::uuid AND user_id = ${userId}::uuid
          FOR UPDATE
        `;
        const facts = await this.readAccessFacts(tx, channelId, userId);
        if (facts !== null) {
          // Both may have changed since the job read the row (UL-565): `recordEverywhere` makes it
          // forced, and another copy of the job completes it. A completed one is not run again: the
          // person may have joined anew since.
          const [row] = await tx.$queryRaw<(VoiceRevocationReason & { completed: boolean })[]>`
            SELECT r.forced, r.completed_at IS NOT NULL AS completed,
                   ${SESSION_ENDED} AS "sessionEnded",
                   EXISTS (
                     SELECT 1 FROM sessions s
                     WHERE s.revoked_at IS NULL AND s.id IN (
                       SELECT st.session_id
                       UNION ALL
                       SELECT session_id FROM voice_access_revocations
                       WHERE channel_id = st.channel_id AND user_id = st.user_id
                         AND session_id IS NOT NULL)) AS "liveSession"
            FROM voice_access_revocations r
            JOIN voice_access_states st
              ON st.channel_id = r.channel_id AND st.user_id = r.user_id
            WHERE r.id = ${revocationId}::uuid`;
          if (row === undefined || row.completed) return 'completed';
          if ((await run(tx, facts, await queryCutoff(tx), row)) === 'watching') return 'watching';
        }
        await tx.$executeRaw`
          UPDATE voice_access_revocations
          SET completed_at = COALESCE(completed_at, clock_timestamp())
          WHERE id = ${revocationId}::uuid
        `;
        return 'completed';
      },
      // At most two LiveKit RPCs of 3 s each + cutoff wait ≤ ~1.1 s; 15 s bounds lock waits with margin.
      { timeout: 15_000 },
    );
  }

  /**
   * Must run AFTER a bare `removeParticipant` RPC, successful or failed, inside `withLockedBareRevocation`,
   * while the caller still holds the state `FOR UPDATE`.
   *
   * Cutoff is `S + 1` (end of second `S`), covering every old token with `nbf <= S`. A token signed
   * AFTER locks are released gets whole-second `nbf = floor(t)`. This sleeps until the DB clock is
   * past `cutoff + margin` (`+ 0.1` s safety margin for wake-up/clock skew), so any post-lock token
   * has `nbf = floor(t) >= cutoff` and is never revoked by this bare cutoff. Never call when bare
   * RPC was skipped (no revocation entry was written).
   */
  async waitForBareCutoff(tx: Prisma.TransactionClient, cutoffEpoch: bigint): Promise<void> {
    await tx.$executeRaw`
      SELECT pg_sleep(
        GREATEST(
          0.0,
          (${cutoffEpoch}::float8 - extract(epoch FROM clock_timestamp())) + 0.1
        )
      )
    `;
  }

  /**
   * Rotates generations on an actual re-grant: generation 1 for a brand-new state, otherwise +1.
   * Never decreases a generation and never touches memberships. No session has a token of the new
   * generation yet.
   */
  async rotateGenerations(
    tx: Prisma.TransactionClient,
    channelIds: readonly string[],
    userId: string,
  ): Promise<void> {
    const ids = normalizedIds(channelIds);
    if (ids.length === 0) return;
    await tx.$executeRaw`
      INSERT INTO voice_access_states (channel_id, user_id, generation)
      SELECT x.channel_id, ${userId.toLowerCase()}::uuid, 1
      FROM unnest(${ids}::uuid[]) AS x(channel_id)
      ORDER BY 1
      ON CONFLICT (channel_id, user_id)
      DO UPDATE SET generation = voice_access_states.generation + 1, session_id = NULL
    `;
  }

  /** `count` database-generated UUIDv7 ids, for rows that must know each other's id. */
  async mintIds(tx: Prisma.TransactionClient, count: number): Promise<string[]> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT uuidv7()::text AS id FROM generate_series(1, ${count}::int)
    `;
    return rows.map(({ id }) => id);
  }

  /**
   * Inserts revocation rows. Invariant: the caller (`record`) holds `FOR UPDATE` on the matching
   * `voice_access_states` rows and already verified via `listPendingRevocationGenerations` that no
   * PENDING revocation for `(channelId, userId, generation)` exists — matching the partial unique
   * index `voice_access_revocations_pending_generation_key`. Completed rows never block a new row.
   */
  async insertRevocations(
    tx: Prisma.TransactionClient,
    data: {
      id: string;
      channelId: string;
      userId: string;
      generation: bigint;
      protocolVersion: number;
      jobId: string;
      forced: boolean;
      sessionId: string | null;
    }[],
  ): Promise<void> {
    await tx.voiceRevocation.createMany({ data });
  }

  /**
   * Makes the pending revocations of the states' current generations forced: `record` adds no second
   * row for them. Under the same state locks as `insertRevocations`.
   */
  async forcePending(
    tx: Prisma.TransactionClient,
    userId: string,
    states: readonly VoiceSessionGeneration[],
  ): Promise<void> {
    await tx.voiceRevocation.updateMany({
      where: {
        userId,
        completedAt: null,
        OR: states.map(({ channelId, generation }) => ({ channelId, generation })),
      },
      data: { forced: true },
    });
  }

  findById(id: string): Promise<VoiceRevocationRow | null> {
    return this.prisma.voiceRevocation.findUnique({ where: { id }, select: revocationSelect });
  }

  findState(channelId: string, userId: string): Promise<VoiceAccessStateRow | null> {
    return this.prisma.voiceAccessState.findUnique({
      where: {
        channelId_userId: { channelId: channelId.toLowerCase(), userId: userId.toLowerCase() },
      },
      select: { channelId: true, userId: true, generation: true },
    });
  }

  /**
   * Fresh cutoff from the database clock for a `removeParticipant` RPC: end of the current second,
   * so a token signed earlier in this second (`nbf` = whole current second) is strictly before it.
   * LiveKit rejects cutoffs older than 60 s, so historical timestamps are never reused.
   */
  async freshRevokeCutoff(tx?: Prisma.TransactionClient): Promise<bigint> {
    return queryCutoff(tx ?? this.prisma);
  }

  /** Unfinished revocations created before `olderThan`, keyset-paginated by `(createdAt, id)`. */
  async listPendingBefore(
    olderThan: Date,
    limit: number,
    after?: { createdAt: Date; id: string },
  ): Promise<PendingVoiceRevocation[]> {
    return this.prisma.$queryRaw<PendingVoiceRevocation[]>`
      SELECT id::text AS id, job_id::text AS "jobId", created_at AS "createdAt"
      FROM voice_access_revocations
      WHERE completed_at IS NULL AND created_at < ${olderThan}
        ${
          after
            ? Prisma.sql`AND (created_at, id) > (${after.createdAt}::timestamptz, ${after.id}::uuid)`
            : Prisma.empty
        }
      ORDER BY created_at, id
      LIMIT ${limit}
    `;
  }
}
