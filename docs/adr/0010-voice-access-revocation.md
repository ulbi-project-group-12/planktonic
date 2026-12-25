# ADR-0010: Durable voice access revocation and generation identities

- **Status:** Proposed
- **Date:** 2026-12-25
- **Participants:** UL-767 implementation team (decision draft for lead review)
- **Ticket:** UL-767

## Context

Join tokens of LiveKit voice rooms (UL-441, `VOICE_TOKEN_TTL_SECONDS` = 600 s) are checked only when a
participant connects. Until UL-767, removing a member from a channel, project or workspace called
`VoiceRoomsService.removeFromRooms` after commit with in-process retries at 2 s, 10 s and 30 s. A
process restart dropped pending retries, the last failure dropped the removal forever, and reading
the channel list after commit could miss a room or fail without a durable record. A token could also
be signed between the last `AccessService.assertCanRead` check and `toJwt()` after a removal had
committed.

Bare LiveKit participant identities (`identity = user.id`) cannot tell a session from before a
removal apart from a new, permitted session after re-add. Re-checking `channel.read` before a retry
protects the new call only by never revoking the old one. The in-process code also noted that LiveKit
rejects a `revokeTokenTs` that is too old (60 s), which conflicts with unbounded delayed retries.

LiveKit `v1.14.0` (`infra/livekit/livekit.yaml`) keeps token revocations in its own Redis
(`token_revocation.ttl: 11m10s`, longer than a 10-minute token). That Redis has no persistence and is
separate from the app Redis that stores BullMQ. LiveKit keys `revokeTokenTs` against the JWT `nbf`
(whole seconds): a removal must cover tokens issued up to its commit.

ACL facts do not change (ADR-0002 §4): `PUBLIC` needs workspace and project membership, `PRIVATE`
also needs channel membership, `DM`/`GROUP` need workspace membership and a `channel_members` row.
Membership rows are hard-deleted on removal; `DM`/`GROUP` `channel_members` survive workspace
removal and regain access on rejoining the workspace. PRIVATE access is regained only by a new invite
and its acceptance, project `PUBLIC` by `addProjectMember`, and workspace `DM`/`GROUP` by workspace
`acceptInvite` with outcome `joined`. There is no self-leave endpoint for a workspace.

## Decision

### 1. Durable model (`voice.prisma`)

| Table / model                                      | Columns and constraints                                                                                                                                                                                                                                                                                                                  | Purpose and reason                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `voice_access_states` (`VoiceAccessState`)         | PK `(channel_id, user_id)`; `generation BIGINT NOT NULL DEFAULT 1` (`CHECK (generation >= 1)`); FK `channel_id → channels.id ON DELETE CASCADE`, `user_id → users.id ON DELETE RESTRICT`                                                                                                                                                 | Single monotonic voice generation source per pair. Survives membership removal, dies with its channel. Not stored on the three membership tables, which have different lifetimes (`channel_members` absent for `PUBLIC` readers, kept for `DM`/`GROUP`).                                                                                                                                                       |
| `voice_access_revocations` (`VoiceRevocation`)     | `id UUID PK DEFAULT uuidv7()`; `(channel_id, user_id)` composite FK → `voice_access_states` `ON DELETE CASCADE`; `generation BIGINT` (`CHECK >= 1`); `protocol_version INT` (`CHECK IN (1, 2)`); `job_id UUID UNIQUE NOT NULL` (full unique index); `created_at TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP`; `completed_at TIMESTAMPTZ(3)` | Durable operations of ended generations. Several sequential completed rows MAY share `(channel_id, user_id, generation)` (e.g. re-grant without rotate by an old API during rolling). `job_id` is the outbox id and BullMQ job id (fresh `outbox.id` per new row). `completed_at` is set only after required LiveKit RPCs succeed (404 `not_found` counts), and only under `voice_access_states` `FOR UPDATE`. |
| Partial indexes (raw SQL, noted in `voice.prisma`) | Partial UNIQUE `voice_access_revocations_pending_generation_key (channel_id, user_id, generation) WHERE completed_at IS NULL`; non-unique `voice_access_revocations_pending_idx (created_at, id) WHERE completed_at IS NULL`                                                                                                             | At most ONE **pending** revocation per generation (dedup without blocking a later act after completion); keyset scan for recovery. Full `UNIQUE(channel_id, user_id, generation)` was deliberately rejected: completed history must not suppress a new revocation.                                                                                                                                             |

`Outbox.processedAt` keeps its single meaning: the relay enqueued the row. Only
`VoiceRevocation.completedAt` means LiveKit access was revoked.

### 2. Migration, backfill and lazy states

- Created with `pnpm db:new voice_access_revocation`; existing `main` migrations are untouched.
- Both tables are new, so indexes are created directly on them; `CREATE INDEX CONCURRENTLY` and long
  locks on hot existing tables are unnecessary.
- The backfill inserts generation `1` with `INSERT … SELECT … ON CONFLICT DO NOTHING` for currently
  allowed pairs of an active user (`users.deactivated_at IS NULL`):
  - `PUBLIC`: workspace membership + project membership + non-null `project_id`;
  - `PRIVATE`: project membership + channel membership;
  - `DM`/`GROUP`: workspace membership + `channel_members` row.
- The backfill runs plain `SELECT`s on `users`, `workspace_members`, `project_members`,
  `channel_members` and `channels`: it does not rewrite them and never takes `ACCESS EXCLUSIVE` on
  them. Its duration and query plan must still be measured on a staging-sized dataset before deploy.
- Rows for pairs that gain access after backfill (including through an old API during rolling
  deploy) are created lazily at generation 1 by token issuance and removal
  (`INSERT … ON CONFLICT DO NOTHING`). Only an actual re-grant after a removal rotates the
  generation; primary channel/DM/GROUP creation needs no state write.

### 3. Transactional recording and generation rotation

Membership changes and revocations commit or roll back together:

- `ChannelsRepository.removeMember` and `leaveChannel` call the service's `record` callback after
  the `channel_members` row was actually deleted, for PRIVATE removal, PRIVATE leave and GROUP leave.
- `WorkspaceRepository.removeProjectMember` (admin remove and `leaveProject` self-leave) records for
  every channel of the project read inside the transaction after memberships are locked.
- `WorkspaceRepository.removeMember` records for every channel of the workspace read inside the
  transaction after `workspace_members` is deleted under `FOR UPDATE`. Post-commit channel listing,
  `VoiceRoomsService.removeFromRooms` and its fallback lists are removed. `channel:removed` UI hints
  and task/handover announcements are unchanged and still happen after commit.
- Generation rotation (`INSERT … ON CONFLICT (channel_id, user_id) DO UPDATE SET generation =
voice_access_states.generation + 1`) runs inside the same transaction and only when new access is
  granted:
  - `WorkspaceRepository.addProjectMember`: `PUBLIC` channels of the project, only when `project_members` was inserted;
  - `ChannelsRepository.acceptInvite` (PRIVATE): the channel, only when `channel_members` was inserted;
  - `WorkspaceRepository.acceptInvite`: the user's `DM`/`GROUP` channels of the workspace, only when outcome is `joined`.

Repositories accept these callbacks from services (`tx: Prisma.TransactionClient`) so no
repository imports a service and every voice write rolls back with its membership write, including
`40P01` retries (`withDeadlockRetry` re-runs the whole transaction).

**Pending-only deduplication of revocations.** Narrow removals followed by broader ones (e.g.
PRIVATE `removeMember` → `removeProjectMember` or workspace `removeMember`, GROUP `leaveChannel` →
workspace `removeMember`, `removeProjectMember`/`leaveProject` → workspace `removeMember`) often
target the same channel at the SAME unchanged generation. `record` deduplicates **only against
pending rows**, never against completed ones:

1. It first locks all affected `voice_access_states` rows `FOR UPDATE` in ascending `channel_id`
   order (`lockStatesForRecord`, `INSERT … ON CONFLICT DO NOTHING` then `SELECT … FOR UPDATE`).
2. **After** holding those locks it reads **only `completed_at IS NULL`** revocations for
   `(userId, channelIds)` (`listPendingRevocationGenerations`). Postgres `READ COMMITTED` gives each
   statement a fresh snapshot, so pending rows committed by a concurrent `record` while this
   transaction waited on the state lock are visible and skipped.
3. It calls `OutboxService.add` and inserts `voice_access_revocations` (with fresh `id` and fresh
   `job_id = outbox.id`) **only** for states whose `(channelId, generation)` has no pending row.
   Partial unique index `voice_access_revocations_pending_generation_key (channel_id, user_id,
generation) WHERE completed_at IS NULL` backs this invariant in the database.

`VoiceRevocationRepository.insertRevocation` is the single production writer of
`voice_access_revocations`, and `record` always holds state `FOR UPDATE` when calling it — so two
concurrent `record` transactions cannot both pass the post-lock pending check and hit `P2002`.

**Synchronization with `completed_at` under the same state lock.** Every write of
`completed_at` (both v1 and v2 paths, including v1's early-skip branches) runs **inside**
`withLockedBareRevocation` in the **same transaction** right after the bare step succeeds, while the
worker still holds `voice_access_states` `FOR UPDATE`. It is never written in a separate later
transaction. Consequently `record` (which also acquires state `FOR UPDATE` first) never observes a
row in a half-finished completion window: either the completion already committed before `record`
acquired the state lock (then `record` sees `completed_at IS NOT NULL` and inserts a new row), or the
completion commits after `record` finishes waiting on the state lock.

Why skipping an already-**pending** row is safe even with old-API re-grant without rotate: a pending
row's LiveKit RPCs have either not completed yet or are about to run/retry (recovery). When its bare
step executes, it evaluates `canReadChannelFacts` on freshly locked membership rows **at execution
time** and only then removes bare (or skips bare because access is genuinely restored at that
moment). If the user lost access a second time and the first row still ends up skipping bare because
a later re-grant restored access before its bare lock, that later access is genuinely permitted now;
if user access is denied at bare execution, pending row removes bare for the current denied state.

**Completed rows never suppress future revocations.** On stage 1 an old API may re-grant membership
without rotating `generation` (`generation` stays `N`) after the previous revocation already
completed. Because completed rows have `completed_at IS NOT NULL` and are excluded both from
`listPendingRevocationGenerations` and from the partial unique index, the next removal inserts a
brand-new `voice_access_revocations` row (new `id`, new `job_id = new outbox.id`) for the same
generation number `N`. Worker executes it idempotently and revokes the new bare session/token.
There is never a revocation row without an outbox row or an outbox row without a revocation row.

### 4. Lock ordering and token TOCTOU

Lock order is **channel row → membership rows (`workspace_members`, `project_members`,
`channel_members`) → `voice_access_states`**, with multi-row sets locked in ascending id order:

- Token issuance (`VoiceRepository` transaction):
  1. `SELECT` channel joined to workspace slug `FOR SHARE OF c` (share lock lets concurrent token
     signings proceed, blocks removals and archive updates which take `FOR UPDATE`). Missing channel
     or wrong slug → `404 channel.not_found`.
  2. `workspace_members` (+ active `users`) `FOR SHARE`, then `project_members` `FOR SHARE` (if
     `project_id`), then `channel_members` `FOR SHARE` (if non-`PUBLIC`).
  3. Ensure `voice_access_states` row, then `SELECT … FOR SHARE` of the state row.
  4. Inside the callback, `VoiceService` checks `AccessService.canReadChannelFacts` (`404
channel.not_found` on denial), archive (`403 voice.channel_archived`), LiveKit configuration
     (`503 voice.unavailable`), picks identity and awaits `toJwt()` **before** releasing locks.
- Removals take channel `FOR UPDATE` (channel paths) or `workspace_members` / `project_members` `FOR
UPDATE` on the target (workspace/project paths) first, delete memberships, then take
  `voice_access_states` `FOR UPDATE` in sorted channel id order.
- Both token issuance and worker bare-identity removal call the single shared implementation
  `VoiceRevocationRepository.lockVoiceFactsInTx(tx, channelId, userId, { stateMode, slug? })`:
  identical channel and membership `FOR SHARE` SQL and identical lock order, differing only in the
  final `voice_access_states` lock (`FOR SHARE` for token signing, `FOR UPDATE` for bare removal).

Therefore a removal either waits for an in-flight token signing and then revokes the issued token
(its fresh `revokeTokenTs` exceeds the token's `nbf`), or commits first and the waiting token
transaction re-reads the deleted membership under `FOR SHARE` and answers 404 without signing.
`AccessService.assertCanRead` outside the transaction is never used as the bare-removal security
boundary either.

**Lock safety of the worker's bare-removal transaction (`withLockedBareRevocation`):**

- It acquires channel `FOR SHARE` and memberships `FOR SHARE` **before** requesting `voice_access_states
FOR UPDATE` — identical prefix order to `withTokenAccess`. It never holds a state lock while waiting
  on channel or membership locks.
- Who else holds `voice_access_states` `FOR UPDATE`/write locks? `record` (`lockStatesForRecord`) and
  `rotateGenerations` (`ON CONFLICT DO UPDATE`), both holding their channel/membership locks before
  the state lock. Row-lock order of the three rotate paths relative to the invite row lock:
  - channel `acceptInvite` (PRIVATE): locks channel `FOR UPDATE` → memberships → `channel_members`
    insert → `afterGranted` (`rotate` state locks); after rotate only a plain unlocked
    `findUniqueOrThrow` SELECT.
  - `addProjectMember`: users/wm/pm locks → `project_members` insert → `afterGranted` (`rotate`); after
    rotate only `SELECT clock_timestamp()` (no row locks).
  - workspace `acceptInvite`: user row `FOR UPDATE` → `workspace_members` insert → **`invite.updateMany`
    (takes `FOR UPDATE` row lock on the `invites` row)** → plain unlocked `channel.findMany` SELECT →
    `afterJoined` (`rotate` state locks) → `return`. Here `invite.updateMany` runs **before** `rotate`
    in code (`afterJoined` is placed after invite consumption deliberately), so the invite row lock
    is taken **before** voice-state locks and no row lock of any kind is taken after state locks.
    Even without that ordering, no code path holds an `invites` row lock and then requests a
    `voice_access_states` lock (`createInvite`/`revokeInvite` lock `workspace_members` before `invites`
    and never touch voice states; token signing and bare removal never read `invites`), so no cycle
    `invites → voice_access_states` exists anywhere. With `afterJoined` after `invite.updateMany` the
    graph has no `state → invite` edge either. Therefore none of the rotate writers can hold a state
    lock while waiting on a lock held by the worker's bare-removal transaction.
- The bare-removal transaction is wrapped in `withDeadlockRetry` (a rare `40P01` victim rolls back and
  re-runs the whole locked check + RPC safely) and has a bounded transaction timeout of `15_000` ms
  while LiveKit's RPC timeout is `3_000` ms. If it times out or RPC fails, no `completedAt` is written
  and BullMQ/recovery retries.

### 5. Execution, cutoff and outbox

- Outbox type `voice.access_revoke_requested`, payload `{ revocationId: z.uuid() }`, routed to queue
  `voice.access` (`QUEUES.voiceAccess`), job name `revoke`, options `attempts: 5`,
  `backoff: { type: 'exponential', delay: 2_000 }`. Job id is the outbox id.
- `record` in one transaction: ensure + lock states `FOR UPDATE` in channel-id order → read existing
  **pending** `(channelId, generation)` revocations (`listPendingRevocationGenerations`) → for each
  state without a pending revocation: mint `revocationId` (`SELECT uuidv7()`), call
  `OutboxService.add(tx, 'voice.access_revoke_requested', { revocationId })` (returns outbox row
  `id`), and insert `voice_access_revocations` with that `id` and `job_id = outbox.id`
  (`protocol_version` from config at record time: `1` for `legacy`, `2` for `generation`). States
  with an existing **pending** revocation get neither a second revocation nor a second outbox row;
  states with only **completed** rows get a fresh pair of rows (§3).
- Processors run only in `WorkerModule` (via `VoiceWorkerModule`, never `AppModule`).
- Low-level `VoiceRoomsService.removeParticipant(channelId, identity, revokeTokenTs)` calls LiveKit
  `removeParticipant(room, identity, { revokeTokenTs })`. Only `ServerError` with `status === 404`
  and `code === 'not_found'` is treated as already absent; any other 404 or error throws. When voice
  is not configured (`VOICE_ROOMS` is `null`) it throws, so operations stay pending until LiveKit is
  configured again. No in-process retry loop and no tokens or secrets in logs.
- **Cutoff:** every execution attempt uses a fresh database clock cutoff
  `floor(extract(epoch from clock_timestamp())) + 1`, not the historical `created_at`. LiveKit
  refuses a cutoff older than 60 s, and Postgres `now()` is transaction start, which can predate a
  token signed while a removal waited on locks. A fresh cutoff is safe because a v2 operation only
  removes identity generation `N` (whose issuance ended before the removal committed) and bare
  identity when policy allows; a v2 operation never touches generation `N+1`.
- The processor skips a missing or already `completedAt` row. All `completed_at` writes happen
  inside `withLockedBareRevocation` (under `voice_access_states` `FOR UPDATE`) with
  `COALESCE(completed_at, clock_timestamp())` — never outside state lock and never before required
  RPCs. Generation identity RPC (`v2:...:N`) runs before that transaction, outside locks. Any error
  throws back to BullMQ without setting `completedAt`.
- Processor concurrency is `10` (`@Processor(QUEUES.voiceAccess, { concurrency: 10 })`) so multiple
  channels' bare cutoff waits overlap on different state rows instead of serializing at 1 job/s.
  back to BullMQ without setting `completedAt`.

### 6. Recovery

A Job Scheduler on `voice.access` (`upsertJobScheduler` with id `voice-access-revocation-recovery`,
job name `recover`, `{ every: 30_000 }`) is registered on worker bootstrap, retried on failure and
re-registered every 5 minutes (`setInterval(...).unref()`) because app Redis can lose the scheduler
with the jobs. Both the `voice.access` queue and its processor exist only in the worker contour.

Each sweep processes `completed_at IS NULL` rows older than a 60 s grace period, oldest first in
keyset pages of 200 `(created_at, id)` pairs (at most 10 000 rows per tick; the next tick continues
where the last stopped). Per row, the real BullMQ job state of `job_id` decides:

- `waiting`, `active`, `delayed`, `prioritized` (or `waiting-children`): alive — leave it alone;
- `failed` or `completed` (completed job whose row was never acknowledged): `job.retry(state, {
resetAttemptsMade: true, resetAttemptsStarted: true })` — never `remove()`;
- `unknown` (job lost with Redis or never enqueued): confirm the state is still `unknown` and call
  `queue.add('revoke', { revocationId }, { ...options, jobId: row.jobId })` with the saved `jobId`;
- BullMQ `ErrorCode.JobNotExist` or `ErrorCode.JobNotInState` during repair: race with another
  repair/worker — leave to the next tick.

There is **no terminal `maxRepairs` limit**: exhausting BullMQ attempts or repeated repair cycles
never completes or deletes the database row. A Redis or Postgres error aborts the tick without
confirming a revocation.

### 7. Two-stage protocol (`VOICE_ACCESS_PROTOCOL`)

Env var `VOICE_ACCESS_PROTOCOL` ∈ `legacy` | `generation`, default `legacy`, validated by `envSchema`
(shared by API and worker via `validateEnv` and `validateWorkerEnv`).

- **v2 identity format:** `v2:<lowerUserId>:<generation>` where `<generation>` is the decimal string
  of the `BigInt` generation (no `n` suffix, lowercase user UUID). Identity is stable across repeated
  token issues within one continuous membership and changes on every re-grant. **v1 identity** stays
  the bare lowercase `userId`.
- **Stage 1 — `legacy` (code/identity mode):** migration applied before new containers. New UL-767
  APIs sign bare identities but serialize token issuance under §4 locks and write
  `protocol_version = 1` revocations. A **v1 operation** (`completeBareUnderLock(row, true)`) makes
  its skip-or-remove decision **exclusively on data read under the state `FOR UPDATE` lock**:
  - skip bare RPC (and write `completed_at` in the same lock-holding transaction) when locked
    `voice_access_states.generation !== row.generation` (re-add with rotate happened: generation
    `N+1` has its own pending revocation row from `record`, so ending bare under v1's N is safe) OR
    `AccessService.canReadChannelFacts` on `FOR SHARE` membership facts under lock is `true`;
  - otherwise (locked generation still `row.generation` AND locked `canReadChannelFacts` false)
    execute bare `removeParticipant` + `waitForBareCutoff` under those same locks and write
    `completed_at` before releasing them. A DB error reading locked facts rolls back the tx before
    any RPC and throws to BullMQ for retry — never removes bare on a failed read.
  - **No external `assertCanRead` or pre-lock `findState` is used in `execute` for v1 at all.** An
    external read's result can be stale by the time the worker takes `state FOR UPDATE`, and
    pending dedup means a second removal can arrive between that stale read and the lock without
    inserting another row (the failure fixed after review 3). Locked-only decision makes pending
    dedup safe: whichever committed removal was latest before the worker acquired `FOR SHARE`
    membership locks is what `canReadChannelFacts` sees.
- **Stage 2 — `generation`:** precondition: every API replica that writes memberships or signs
  tokens has been replaced with the new version and old in-process retries have ended.
  - New tokens carry `v2:<lowerUserId>:<generation>`; new revocations are `protocol_version = 2`.
  - v2 execution **always** removes `v2:<lowerUserId>:<generation>` with a fresh cutoff (outside a DB
    transaction: this identity belongs only to ended generation `N` and is never re-issued for `N+1`).
  - v2 execution then handles legacy bare `<lowerUserId>` via **`completeBareUnderLock`** — a
    lock-protected gate, never an unconditional RPC:
    1. `withLockedBareRevocation` opens a transaction, locks channel `FOR SHARE`, memberships `FOR
SHARE` and `voice_access_states` `FOR UPDATE` (§4), and computes a fresh DB clock cutoff
       `cutoff = floor(extract(epoch FROM clock_timestamp())) + 1` (`S + 1`, end of second `S`) inside
       the transaction **after** locks are held.
    2. It evaluates `AccessService.canReadChannelFacts` synchronously on those locked facts. If the
       user **currently has read access** (re-added, access restored during mixed rollout or after
       rollback to `legacy`), bare RPC is **skipped entirely** — no cutoff, no `pg_sleep` — and
       `completed_at` is set under the same state lock (v1 early-skip branches also go through this
       wrapper so `completed_at` is never written without the state lock).
    3. Only when `canReadChannelFacts` is **`false`** does it call `removeParticipant` for bare
       identity with that cutoff **while still holding the locks**. After the RPC succeeds it calls
       `VoiceRevocationRepository.waitForBareCutoff(tx, cutoff)` (all `pg_sleep`/`clock_timestamp` SQL
       stays in `*.repository.ts`):
       `SELECT pg_sleep(GREATEST(0.0, (cutoff - extract(epoch FROM clock_timestamp())) + 0.1))`.
       Postgres `pg_sleep` sleeps at least the requested duration, so it returns only once DB clock
       is `>= cutoff + 0.1` s (margin `0.1` s = 100 ms covers scheduling wake-up and small API/DB
       clock skew; wait duration is `0`–~1.1 s and is `0` immediately if RPC already crossed the
       boundary). Only after that does the wrapper update `completed_at` in the **same** transaction
       and commit, releasing locks after `clock_timestamp() >= cutoff + 0.1` s.
  - Why this closes TOCTOU between bare check and bare RPC:
    - Any `VoiceService` token signing (bare in `legacy` or `v2:` in `generation`) locks
      `voice_access_states` `FOR SHARE` before `toJwt()`. While the worker holds state `FOR UPDATE`
      from membership check through bare RPC return, no new token of any identity can be signed.
      A token that signed before worker acquired locks was signed when user still had no access
      (so user could not have obtained a new permitted bare token); a token signed after worker
      commits is signed after the bare `removeParticipant` RPC has already returned.
    - Every new-API re-grant path (`addProjectMember`, `acceptInvite`, workspace `acceptInvite`)
      takes `voice_access_states` row locks (`rotate` `ON CONFLICT DO UPDATE` or `record` `FOR UPDATE`)
      before committing re-add. If such a re-add commits after worker's bare step, it commits after
      worker's bare RPC already completed — so it never disconnects that permitted bare call. If it
      commits before worker acquires locks, worker's `FOR SHARE` membership reads see the new
      membership rows and `canReadChannelFacts` returns `true` → bare is skipped. **Precondition of
      BOTH stages (§8 steps 3–4):** no UL-767 voice worker may run while any pre-UL-767 API that
      bypasses locks is still serving requests.
    - **Why the post-RPC cutoff wait makes `nbf` and cutoff disjoint:** cutoff is `S + 1`. Every
      token signed before/during removal has whole-second `nbf <= S < cutoff` and is revoked. While
      the worker sleeps until DB clock `>= cutoff + 0.1` it still holds state `FOR UPDATE` (and
      channel `FOR SHARE`), which blocks `rotate` (needed for new-API re-grant commit) and `FOR SHARE`
      token signing. Any new token signed **after** locks are released therefore has
      `nbf = floor(API_now) >= cutoff` — it is **never** revoked by this cutoff (`nbf < cutoff` is
      false). This assumes NTP-synchronized clocks between API and Postgres hosts — an assumption
      LiveKit `nbf` vs server-clock verification already requires for token auth to work at all.
    - Holding locks across RPC + cutoff wait costs at most `~3 s RPC timeout + ~1.1 s sleep` inside a
      `15 s` transaction timeout; a waiting token transaction (default 5 s Prisma tx timeout) only
      ever waits behind a fast RPC + ≤1.1 s sleep (~1.15 s typical bound), never behind a hung RPC
      because a timed-out RPC rolls back without sleeping.
  - Dual bare removal is therefore preserved exactly when it is safe and needed — when the user
    **still has no access** (pre-v2 bare sessions of an un-re-added user are disconnected and their
    bare tokens revoked). Token TTL alone does not prove a pre-v2 bare call ended, which is why the
    bare removal is kept for that case. Identity of generation `N+1` is never removed.
  - A leftover v1 operation (`protocol_version = 1`) executed by a worker follows the exact v1
    locked-only rules above regardless of the worker's current `VOICE_ACCESS_PROTOCOL` value.
- **Transition limitation (accepted explicitly):** bare identity cannot tell an old pre-v2 session
  apart from a new permitted bare session after re-add. Consequently, when a v2 bare removal finds
  that the user **has regained read access**, it intentionally **leaves any pre-v2 bare session of
  that user connected** rather than risk disconnecting their permitted call (same trade-off as v1
  skip). Only generation identities separate sessions precisely; v2 `v2:<user>:N` revocation is
  exact and unaffected by this trade-off.

### 8. Mandatory rollout and rollback runbook

**Fundamental rule:** `FOR UPDATE`/`FOR SHARE` locks and the `pg_sleep` cutoff hold serialize **only
lock-aware (UL-767) writers**. Pre-UL-767 API code mutates memberships and signs bare JWTs without
touching `voice_access_states`, so **a UL-767 voice worker must NEVER execute voice RPCs concurrently
with pre-UL-767 API replicas** — neither during rollout nor during rollback.

**Why old workers are harmless during API rollout, and what their limits are:** pre-UL-767 workers
do not have `voice.access_revoke_requested` in `OUTBOX_EVENTS` and do not have `QUEUES.voiceAccess`
(`voice.access`) in `QUEUES`, so (a) their `OutboxRelay` never selects, enqueues or marks processed
voice outbox rows (they stay `processed_at IS NULL` in Postgres), and (b) they have no BullMQ
`@Processor` consumer for `voice.access` at all and never read that Redis queue. Old workers only
process old outbox/job types. Conversely, a UL-767 voice worker **does** consume `voice.access` and
cannot be mixed with pre-UL-767 API writers.

**Mandatory 5-step rollout sequence (stage 1 → stage 2):**

1. **Apply the migration first.** Run `20261225075102_voice_access_revocation` via `prisma migrate
deploy` before any new UL-767 containers start (creates `voice_access_states` and
   `voice_access_revocations`, backfills generation 1 for currently allowed active pairs). Measure
   backfill duration/plan on staging volume beforehand.
2. **Roll ALL API replicas to UL-767 code with `VOICE_ACCESS_PROTOCOL=legacy` (stage 1), keeping old
   pre-UL-767 workers running (and NO new UL-767 workers started yet).** New UL-767 APIs write durable
   `protocol_version = 1` revocations + voice outbox rows and already serialize their bare token
   issuance under locks. Old workers leave the unknown voice outbox rows unprocessed in Postgres;
   no one executes LiveKit revocations from those rows yet — they accumulate safely as pending
   (`completed_at IS NULL`). During this step pre-UL-767 API replicas may still exist and old
   in-process `removeFromRooms` retries may still run: that is acceptable precisely because no
   UL-767 voice worker is executing concurrently.
3. **Wait until EVERY pre-UL-767 API replica/pod has fully terminated.** Verify zero old API pods
   remain and their in-process `removeFromRooms` retry chains (2 s/10 s/30 s delays) have stopped
   with their processes (container/pod termination kills in-process timers). Old workers running
   meanwhile execute only old outbox/job types — they never call LiveKit for voice rows.
4. **Only now stop old pre-UL-767 workers and start NEW UL-767 workers with
   `VOICE_ACCESS_PROTOCOL=legacy`.** From this moment all API writers are lock-aware UL-767 code
   and the only workers executing voice revocations are UL-767. The new workers run the outbox
   relay on accumulated rows (recovery also re-enqueues missing jobs after grace) and drain all
   accumulated v1 operations. Verify `voice_access_revocations` `completed_at IS NULL` count drains
   to 0 (or normal live baseline) before moving to step 5.
5. **Stage 2: switch `VOICE_ACCESS_PROTOCOL=generation` on ALL API replicas and ALL workers.**
   New tokens use `v2:<lowerUserId>:<generation>`; new revocations have `protocol_version = 2`.
   Keep all workers UL-767 code (never reintroduce pre-UL-767 API pods). v2 `v2:...:N` generation
   removal plus the lock-gated legacy bare removal continue; leftover v1 rows follow locked v1
   rules.

**Rollback runbook:**

- **Supported config-only rollback (recommended, no lock-gate loss):** change ONLY
  `VOICE_ACCESS_PROTOCOL` from `generation` to `legacy` on **new UL-767 API replicas and new UL-767
  workers** (recreate API and worker containers from UL-767 image). Workers execute each row by its
  recorded `protocol_version` and apply the locked v1/v2 bare gates either way, so this flip never
  disables the lock guard and never overlaps lock-unaware writers. Already-recorded v2 rows drain
  under the new worker (`v2:<user>:N` removal plus locked bare decision).
- **If a code rollback to pre-UL-767 API code is unavoidable:** never run the new UL-767 voice
  worker concurrently with pre-UL-767 API writers. Two safe sequences:
  1. _Drain-first (preferred):_ on UL-767 API set `VOICE_ACCESS_PROTOCOL=legacy`, keep the new
     worker until all `voice_access_revocations.completed_at` are set and the `voice.access` queue
     is drained; then **stop the new UL-767 workers first**, and only then roll API/worker code
     back to pre-UL-767.
  2. _Immediate urgent stop:_ **stop all new UL-767 workers first** (so no new voice consumer is
     running), then roll API replicas back to pre-UL-767 code and run only pre-UL-767 workers. While
     pre-UL-767 writers run, voice outbox rows and `voice_access_revocations` stay pending in
     Postgres (old workers ignore them); pre-UL-767 API resumes its old best-effort in-process
     `removeFromRooms` — an explicitly accepted degraded mode during the rollback window. To roll
     forward again, repeat the 5-step rollout from step 3/4: **terminate all pre-UL-767 API pods
     completely before starting the new UL-767 workers**, which then recover and execute every
     pending row still in Postgres.
- **Never drop the new tables or outbox rows on rollback** — durable pending state in Postgres is
  what makes pause-and-resume of voice workers lossless.

### 9. Two different Redis stores

- Losing the **app Redis** (BullMQ jobs and scheduler entries) is recovered from Postgres by §6:
  revocation rows remain uncompleted and get fresh jobs with the same `jobId`.
- Losing **LiveKit's Redis** (room state and token revocation list, non-persistent, TTL 11m10s) is
  **not** recovered by this mechanism. Already-connected participants are re-removed only while a
  revocation is still pending; token-rejoin protection against tokens signed before the cutoff is
  bounded by the 10-minute token TTL, exactly as before UL-767.

## Consequences

- Access revocation survives API/worker restarts, BullMQ attempt exhaustion and total app Redis
  loss, and cannot disconnect a re-added user's new v2 generation call or a new permitted bare call
  issued after re-add.
- Repeated or overlapping removals while a row for that generation is still pending (channel →
  project → workspace, parallel channel and workspace paths) never fail on `P2002` and share one
  pending revocation row per `(channel, user, generation)`. After a row completes, a new removal
  (including after an old-API re-grant without rotate) creates a fresh row — completed rows never
  suppress a new revocation, so a generation number can have multiple sequential completed rows.
- Token signing holds row share locks during local JWT signing (milliseconds, no network calls).
- Rollout and code rollback require an operational ordering rule: a UL-767 voice worker must never
  run concurrently with pre-UL-767 API replicas. During API replacement revocations queue up
  losslessly in Postgres (`Outbox.processed_at IS NULL`, `completed_at IS NULL`) and drain once the
  new worker starts after all old API pods have terminated. Config-only `generation` ↔ `legacy`
  rollback on UL-767 code needs no worker pause.
- Legacy bare removal in the worker holds row locks (channel/memberships `FOR SHARE`, state `FOR
UPDATE`) for the duration of ONE LiveKit RPC (timeout 3 s; transaction timeout 15 s, wrapped in
  `withDeadlockRetry`). Only bare removal pays this RPC-under-lock cost; generation identity
  `removeParticipant` runs outside any DB transaction. A slow LiveKit therefore delays concurrent
  bare token signings and removals of the same memberships for up to the RPC timeout, then those
  retries/requests proceed (or token requests after removal commit get 404 when access is denied).
- Worker count and queue count increase by one queue (`voice.access`) plus one recurring scheduler.
- Monitoring should watch count and max age of `voice_access_revocations WHERE completed_at IS NULL`,
  and worker warnings on failed removal attempts.
- Live verification on a real LiveKit `v1.14.0` stand (kick, token refusal, re-add preservation,
  worker outage, app Redis loss and rolling v1→v2) is required before considering the protocol
  stages proven in production conditions.

## Rejected options

- **Generation columns on `workspace_members` / `project_members` / `channel_members`:** rejected —
  hard-deleted on removal, absent on `PUBLIC` `channel_members` and inconsistent lifetimes for
  `DM`/`GROUP` across workspace membership; re-adds could reset or diverge generations.
- **Keep post-commit `removeFromRooms` with in-process retries:** rejected — loses work on restart,
  after the last retry or on post-commit DB failures; inherently best-effort.
- **Fixed cutoff `createdAt` reused across retries:** rejected — fails LiveKit's 60 s cutoff age
  limit after long outages and Postgres `now()` can predate locks acquisition.
- **Always removing bare identity on every retry regardless of generation/access:** rejected — it
  disconnects a re-added user's permitted bare call after rollback to `legacy` or mixed-protocol
  rollout (the failure mode of the first review).
- **Running a new UL-767 voice worker alongside pre-UL-767 API replicas during stage 1 or rollback:**
  rejected — old APIs do not lock `voice_access_states` for re-add or token signing, so neither
  `FOR UPDATE`/`FOR SHARE` nor `pg_sleep` can serialize worker bare removal against them. Instead,
  voice operations queue durably in Postgres while all APIs become UL-767 lock-aware and while old
  API pods finish, and only then do UL-767 workers start.
- **Deciding v1 bare skip from external `assertCanRead` / pre-lock `findState` before locking state:**
  rejected — pending dedup can let a new removal commit between the stale external read and the
  worker's `state FOR UPDATE` lock, causing `skipBare` to mark the single shared pending row
  completed without RPC. The decision is made only from locked facts and locked `generation`.
- **Checking `assertCanRead` outside locks before an unconditional v2 bare RPC:** rejected — a user
  can re-add and obtain a bare token between the check and the RPC; a DB access re-check alone does
  not close that TOCTOU window. The check must be `canReadChannelFacts` on facts read `FOR SHARE`
  with state `FOR UPDATE` held until the bare RPC returns.
- **Serializing bare removal by holding `voice_access_states FOR UPDATE` while reading memberships
  afterwards (state → memberships order):** rejected — inverts `record`/removal lock order
  (memberships → state) and can deadlock. Bare removal uses the same channel/memberships → state
  prefix order as token signing and `record`.
- **Storing generation inside the JWT client-visible response or changing REST contracts:**
  unnecessary — LiveKit `identity` is inside the opaque signed JWT; `packages/contracts` and web are
  untouched.

## Deferred / open questions

- Cleanup/retention job for very old `completed_at IS NOT NULL` rows and their processed outbox
  rows: not needed for correctness (partial index keeps the pending scan small); can be added with
  general outbox retention.
- Measuring backfill duration and `EXPLAIN` on production-sized staging data: operational step before
  stage 1 deploy (no blocking DDL on existing tables is expected).
- Live LiveKit `v1.14.0` verification results and manual rolling/rollback exercise: to be recorded in
  the PR's test section by the verifier.
