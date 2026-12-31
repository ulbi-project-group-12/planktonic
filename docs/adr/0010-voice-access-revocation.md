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

| Table / model                                      | Columns and constraints                                                                                                                                                                                                                                                                                                                                                           | Purpose and reason                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `voice_access_states` (`VoiceAccessState`)         | PK `(channel_id, user_id)`; `generation BIGINT NOT NULL DEFAULT 1` (`CHECK (generation >= 1)`); FK `channel_id → channels.id ON DELETE CASCADE`, `user_id → users.id ON DELETE RESTRICT`; `session_id UUID NULL`, no FK (UL-1098, §3)                                                                                                                                             | Single monotonic voice generation source per pair. Survives membership removal, dies with its channel. Not stored on the three membership tables, which have different lifetimes (`channel_members` absent for `PUBLIC` readers, kept for `DM`/`GROUP`).                                                                                                                                                       |
| `voice_access_revocations` (`VoiceRevocation`)     | `id UUID PK DEFAULT uuidv7()`; `(channel_id, user_id)` composite FK → `voice_access_states` `ON DELETE CASCADE`; `generation BIGINT` (`CHECK >= 1`); `protocol_version INT` (`CHECK IN (1, 2)`); `job_id UUID UNIQUE NOT NULL` (full unique index); `created_at TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP`; `completed_at TIMESTAMPTZ(3)`; `session_id UUID NULL`, no FK (UL-1098) | Durable operations of ended generations. Several sequential completed rows MAY share `(channel_id, user_id, generation)` (e.g. re-grant without rotate by an old API during rolling). `job_id` is the outbox id and BullMQ job id (fresh `outbox.id` per new row). `completed_at` is set only after required LiveKit RPCs succeed (404 `not_found` counts), and only under `voice_access_states` `FOR UPDATE`. |
| Partial indexes (raw SQL, noted in `voice.prisma`) | Partial UNIQUE `voice_access_revocations_pending_generation_key (channel_id, user_id, generation) WHERE completed_at IS NULL`; non-unique `voice_access_revocations_pending_idx (created_at, id) WHERE completed_at IS NULL`, `voice_access_revocations_session_idx (user_id, channel_id, generation) WHERE session_id IS NOT NULL` (UL-1098)                                     | At most ONE **pending** revocation per generation (dedup without blocking a later act after completion); keyset scan for recovery; the generations of a session and the session of a generation. Full `UNIQUE(channel_id, user_id, generation)` was deliberately rejected: completed history must not suppress a new revocation.                                                                               |

`Outbox.processedAt` keeps its single meaning: the relay enqueued the row. Only
`VoiceRevocation.completedAt` means LiveKit access was revoked.

### 2. Migration, backfill and lazy states

- Created with `pnpm db:new voice_access_revocation`; existing `main` migrations are untouched.
- Both tables are new, so indexes are created directly on them; `CREATE INDEX CONCURRENTLY` is not
  needed.
- The backfill inserts generation `1` with `INSERT … SELECT … ON CONFLICT DO NOTHING` for currently
  allowed pairs of an active user (`users.deactivated_at IS NULL`):
  - `PUBLIC`: workspace membership + project membership + non-null `project_id`;
  - `PRIVATE`: project membership + channel membership;
  - `DM`/`GROUP`: workspace membership + `channel_members` row.
- The backfill runs plain `SELECT`s on `users`, `workspace_members`, `project_members`,
  `channel_members` and `channels`: it does not rewrite them and never takes `ACCESS EXCLUSIVE` on
  them. Writes do wait, though: `ADD FOREIGN KEY` takes `SHARE ROW EXCLUSIVE` on `channels` and
  `users`, and the backfill runs after it in the same transaction, so until the migration commits
  every write to those two tables waits, message sends included (they lock and update the channel
  row). Reads are not blocked. At our size this is short; measure the duration and the query plan on
  a staging-sized dataset before deploy.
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
- `WorkspaceRepository.removeMember` records for every `PUBLIC` and `PRIVATE` channel of the workspace
  and for the removed user's own `DM`/`GROUP` channels (not other people's): those with their
  `channel_members` row or their `voice_access_states` row. The state covers a GROUP they left through
  a pre-UL-767 API, which records nothing. Not covered: a GROUP created after the migration that they
  joined, called in and left only through old APIs, so that it has neither row. The list is read inside the
  transaction after `workspace_members` is deleted under `FOR UPDATE`. Post-commit channel listing,
  `VoiceRoomsService.removeFromRooms` and its fallback lists are removed. `channel:removed` UI hints
  and task/handover announcements are unchanged and still happen after commit.
- Generation rotation (`INSERT … ON CONFLICT (channel_id, user_id) DO UPDATE SET generation =
voice_access_states.generation + 1`) runs inside the same transaction and only when new access is
  granted:
  - `WorkspaceRepository.addProjectMember`: `PUBLIC` channels of the project, only when `project_members` was inserted;
  - `ChannelsRepository.acceptInvite` (PRIVATE): the channel, only when `channel_members` was inserted;
  - `WorkspaceRepository.acceptInvite`: the user's `DM`/`GROUP` channels of the workspace, only when outcome is `joined`.

**Forced revocations (UL-565).** A ban and a sign-out everywhere by a platform admin record for every
channel where the user has a `voice_access_states` row, with `voice_access_revocations.forced = true`;
a pending row of the same generation becomes forced. A sign-out rotates in the same transaction, after
`record`; a ban leaves that to the unban. The memberships stay, so the bare step does not go by access:
a forced row always removes the bare identity. The worker reads `forced` under the state lock, so an
upgrade that commits while the job runs counts. In `generation` a person who has joined again is
`v2:<user>:N+1` and stays. In `legacy` they have the same bare identity, so one who joined again before
the job ran is disconnected once and asks for a new token; the cutoff also ends the tokens issued
before the sign-out.

**An ended session (UL-1098).** A generation is never shared by two sessions, and the session it was
signed for is stored: of the current one in `voice_access_states.session_id`, of an ended one in
`voice_access_revocations.session_id`.

- Signing for the session that holds the state keeps the generation. For another one it first records
  the generation held and then takes the next one. `NULL` (a token from before the column, or none
  signed yet) is taken over as it is. `rotate` clears the column. A person is in a room from one device,
  the last to join: in `legacy` LiveKit replaces the shared identity on connect; in `generation` the
  worker removes the replaced one, already when the other device has only asked for a token.
- Whoever ends some sessions of a user (one, all others, own sign-out, reuse of a refresh token,
  two-factor turned on) locks the user's row first and calls `recordSessions` last: one row for each
  channel where such a session ever got a token, with its newest generation there. Token signing
  share-locks the user's row, so a token signed first is recorded here and a request that waited gets
  `401`. Not `forced`, nothing is rotated.
- A password reset and a completed two-factor recovery end all sessions. They call `recordAllSessions`:
  a forced row for every voice state, as in a ban, and a rotation. This also ends a call whose session is
  unknown. In `legacy` a new sign-in that joins before the worker ran is disconnected once, as above.

**Who is connected (`legacy`).** All sessions of a person share the bare identity, so who asked for a
token last says nothing about whose call it is. A `legacy` token carries its generation in the
participant attribute `generation`. LiveKit copies the attributes into the tokens it renews, and the
participant cannot change them. The others in the room can read it: a small counter, the same number
that a `generation` identity shows; never a session id. When a session has ended, the bare step reads
the participant under the state lock:

| Connected                                                   | What the worker does                                                                                 |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| a generation of an ended session, or of one that is unknown | removes it; the cutoff also ends every older token of the identity. Done                             |
| no attribute (joined with a token from before this release) | the same: the ended session must not stay. A call of the session that stays drops once               |
| a generation of a live session                              | leaves it, has LiveKit refuse older tokens, looks again                                              |
| nobody, but a live session ever got a token here            | looks again: that session may be joining or be back in a moment, and a cutoff would refuse its token |
| nobody, and no live session ever got a token here           | sends the cutoff at once. Done                                                                       |

**Looking again.** An ended session that was replaced in the room still has a token that LiveKit accepts:
LiveKit signs one of 10 minutes on every connect and every 5 minutes. So the row stays open and its job is
postponed (`DelayedError`, no attempt spent): by 15 s in the first 11 minutes, when a token from before the
watch may still be valid, and by 60 s after that. The job keeps the first look, the participant (`sid`, new
with every join) and since when it has been the same one. If a look finds the ended session, it is removed
with all its tokens, and the live one can join again. The watch ends in one of these ways:

- **The same live participant for 11 minutes.** One identity is connected once, so nobody else has joined in
  that time and got a newer token, and the last one from before has expired. Any other participant starts
  this anew.
- **An empty room at every look for 11 minutes.** Then the bare identity is removed once more: that refuses
  every token signed so far, one from between two looks included.
- **12 hours in all**, when the participant keeps changing. The bare identity is removed with all its
  tokens: a live call drops once and can join again. So a row always closes. The limit is longer than calls
  last, because a full reconnect every few minutes is ordinary on a poor connection and must not cost
  anybody the call; such a watch ends 11 to 12 minutes after the connection has settled or the person has
  left. Ending at a limit without the removal was rejected: nothing would show that no token is left.

At each look `UpdateParticipant` with an unchanged permission also makes LiveKit send the live participant a
new token and refuse those older than a minute, without a disconnect. This is best effort and ends no watch:
LiveKit v1.14.0 answers with success also when it could not store the revocation (checked in the source).
`RemoveParticipant` with `revoke_token_ts` does report that error, and the job is then retried.

A removal, a ban or a sign-out everywhere may meet a watched row of the same generation, whose job is
postponed. `record` then adds no second row but an outbox row for one more job on the same revocation
(`once: true`), so the call ends as fast as after any other removal. That job runs after the commit and takes
the state lock, so it also comes after a look that is under way. It never watches: it completes the row, or
leaves the watch to the row's own job, which finds a completed row and stops. If it is lost or fails, the next
look or the sweep ends the call.

A look costs up to three LiveKit calls: about 130 in the first 11 minutes, then three a minute. If Redis loses
the job, the watch starts anew with the next look, which only makes it longer.

What remains:

- In `legacy` the sessions of a person share one identity, and only the attribute tells them apart. Full
  separation needs identities of their own: `generation`, the target protocol.
- When some sessions end, a call whose session is unknown (`session_id` is `NULL`: joined before the deploy
  and no token asked for since) is left alone. During a rolling deploy an api of the previous version signs
  tokens without the attribute and without updating the holder.
- A removal refuses every token of the shared identity signed before it. A live session that is just
  connecting at that moment fails once and joins with a new token.
- The plain expiry of a session does not end its call. A session whose row the retention has deleted counts
  as ended.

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
3. It writes the outbox rows (`OutboxService.addMany`) and the `voice_access_revocations` rows (fresh
   `id`, fresh `job_id = outbox.id`), each as one batch insert, **only** for states whose `(channelId, generation)` has no pending row
   (a watched pending row gets one more job, §3 "Looking again").
   Partial unique index `voice_access_revocations_pending_generation_key (channel_id, user_id,
generation) WHERE completed_at IS NULL` backs this invariant in the database.

`VoiceRevocationRepository.insertRevocations` is the single production writer of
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
step executes, it evaluates `canReadChannelFacts` on membership rows read under the state lock **at execution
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
  3. `VoiceService` checks `AccessService.canReadChannelFacts` (`404 channel.not_found` on denial) and
     the archive (`403 voice.channel_archived`). A refused caller never asks for the state lock: they
     would queue behind a running bare removal while holding the channel row.
  4. Read the request's session, in a statement after the lock on `users`: revoked or expired →
     `401` (UL-565). A sign-out everywhere revokes the sessions and rotates under that lock, so a
     request that passed the guard before it gets no token of the new generation.
  5. Ensure `voice_access_states` row, then `SELECT … FOR UPDATE` of the state row, and give it to this
     session (§3, UL-1098). Not `FOR SHARE`: two sessions of one person that both hold the share lock
     and both want to write would deadlock. Only that person's own requests wait here.
  6. LiveKit configuration (`503 voice.unavailable`), identity and `toJwt()`, **before** releasing
     locks.
- Removals take channel `FOR UPDATE` (channel paths) or `workspace_members` / `project_members` `FOR
UPDATE` on the target (workspace/project paths) first, delete memberships, then take
  `voice_access_states` `FOR UPDATE` in sorted channel id order.
- The worker's bare removal takes **only** `voice_access_states` `FOR UPDATE`, then reads the channel
  and membership facts with one plain `SELECT` (`withLockedBareRevocation`).

Therefore a removal either waits for an in-flight token signing and then revokes the issued token
(its fresh `revokeTokenTs` exceeds the token's `nbf`), or commits first and the waiting token
transaction re-reads the deleted membership under `FOR SHARE` and answers 404 without signing.
`AccessService.assertCanRead` outside the transaction is never used as the bare-removal security
boundary either.

**Why the state lock alone is enough for the worker.** The worker (W) holds the state from before it
reads the facts until the RPC has returned and the clock has passed the cutoff. Every transaction
that could make its decision wrong needs the same state row, as its last lock: signing a token (T),
re-adding (A, `rotate`) and removing (R, `record`), all `FOR UPDATE`. `READ COMMITTED` gives
W's `SELECT` a snapshot taken after the lock was granted, so it sees everything those transactions
committed. Both protocols run the same two steps: first remove `v2:<user>:N` with its own cutoff, outside any
transaction, then the "bare step" under the lock. For a protocol 1 row the first call normally finds
nobody (`not_found`); it also shows that LiveKit answers before any lock is taken.

| Order                                                               | Protocol 1 (`legacy`, bare identity)                                                                                                                                        | Protocol 2 (`generation`)                                                                                                                              |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| T, R, W                                                             | R waits for T's membership locks, so R commits after the signing. W runs after R: its cutoff is later than the token's `nbf`, the token and the session end.                | The same for `v2:<user>:N`: its cutoff is read after R committed. The bare step also ends a bare session from before the switch.                       |
| R, T                                                                | T re-reads the memberships under its locks and answers 404. Nothing is signed.                                                                                              | The same.                                                                                                                                              |
| R, W running, T of the removed user                                 | T answers 404 without asking for the state lock.                                                                                                                            | The same.                                                                                                                                              |
| R, A, T, W                                                          | W sees access and skips the RPC. The new call stays; an old bare session stays too (accepted, §7).                                                                          | `v2:<user>:N` ends, `N+1` is never named. The bare step sees access and skips.                                                                         |
| R, W running, A, T                                                  | A waits for the state lock in `rotate`, so it commits after the cutoff has passed. T signs after A: `nbf >= cutoff`, the token is valid.                                    | The same for the bare step. During the generation RPC A does not wait, and does not need to: its tokens carry `N+1`.                                   |
| R, W running, access granted by a write that takes no state lock, T | The grant commits at once. T sees it, waits for the state lock, signs after the cutoff: valid.                                                                              | The same if the token is bare. Every grant of this release rotates; one that does not may only come from an old api, which must not run beside W (§8). |
| R, A, T, R2, W                                                      | R2 waits for T, then adds a row for `N+1`. W on the old row sees no access and ends the bare session; the row of `N+1` repeats it. Both are right.                          | Each row ends its own generation; the bare step as in protocol 1.                                                                                      |
| R, W running, R2 (no A between)                                     | R2 waits for the state lock in `record`. If W has completed the row by then, R2 adds a new one: one more RPC, no loss. If W failed, the row is still open and R2 shares it. | The same.                                                                                                                                              |
| R, R2, W                                                            | R2 finds the pending row and shares it. W reads the facts later than both.                                                                                                  | The same: no token of `N` can be signed between R and R2.                                                                                              |

- **A token for a lost membership signed after the cutoff:** impossible. T holds its membership rows
  `FOR SHARE` until it has signed, so the removal commits later, and the cutoff is read later still.
- **A new allowed call ended by an old operation:** impossible for a token signed by this release.
  Either W saw the access and skipped, or the token was signed after W's cutoff.
- **A deadlock through W:** impossible. W asks for the state as its first lock, holding nothing. After
  it, it writes only its own revocation row, which nobody else locks. A transaction that waits for
  nothing while others wait for it is not part of a cycle. (`withDeadlockRetry` around it stays as a
  guard; a retry is safe.)

**One order of explicit locks everywhere:** channel → memberships → (`invites`) → `voice_access_states`, several
states in ascending channel id order, and no row lock after them. In the three `rotate` paths:

- channel `acceptInvite` (PRIVATE): channel `FOR UPDATE` → memberships → `channel_members` insert →
  `rotate`; then only a plain `SELECT`;
- `addProjectMember`: users and membership locks → `project_members` insert → `rotate`; then only
  `SELECT clock_timestamp()`;
- workspace `acceptInvite`: user row → `workspace_members` insert → `invite.updateMany` → plain
  `SELECT` of channels → `rotate`. The invite is updated before `rotate` on purpose.

The bare-removal transaction has a timeout of `15_000` ms, the RPC one of `3_000` ms. If it times out
or the RPC fails, no `completedAt` is written and BullMQ or the recovery retries.
If the RPC fails, the lock is still held until the cutoff has passed, because LiveKit may have applied
it; the error is thrown after that. This adds at most ~1.1 s after a quick error and nothing after a
timeout, so the lock is never held longer than after a success. It is not guaranteed if the
transaction itself fails (connection lost, timeout): the lock is gone at once, and a re-added user's
new bare token may be refused until the cutoff, for about a second. A repeated join passes.

**The one lock taken out of order** is hidden in a foreign key: inserting a missing state row takes
`FOR KEY SHARE` on its channel. It does not touch sends (`FOR NO KEY UPDATE`), but a project or
workspace removal, which holds the membership by then, can form a cycle with a transaction that holds
the channel `FOR UPDATE` and waits for that membership (`acceptInvite`, `createInvite` and the other
channel changes). Both sides run again when Postgres picks them as the victim (`withDeadlockRetry`):
the removal completes, the channel change sees the removed member and answers its usual refusal.
Locking all channels before the memberships instead would block every channel change of the workspace
for the length of a removal, and two removals could still meet in opposite order.

### 5. Execution, cutoff and outbox

- Outbox type `voice.access_revoke_requested`, payload `{ revocationId: z.uuid() }`, routed to queue
  `voice.access` (`QUEUES.voiceAccess`), job name `revoke`, options `attempts: 5`,
  `backoff: { type: 'exponential', delay: 2_000 }`. Job id is the outbox id.
- `record` in one transaction: ensure + lock states `FOR UPDATE` in channel-id order → read existing
  **pending** `(channelId, generation)` revocations (`listPendingRevocationGenerations`) → for the
  states without a pending revocation: mint two ids each (`mintIds`, `uuidv7()`), insert the outbox
  rows (`OutboxService.addMany`) and then the `voice_access_revocations` rows with
  `job_id = outbox.id`. The number of queries does not depend on the number of channels
  (`protocol_version` from config at record time: `1` for `legacy`, `2` for `generation`). States
  with an existing **pending** revocation get neither a second revocation nor a second outbox row;
  states with only **completed** rows get a fresh pair of rows (§3).
- Processors run only in `WorkerModule` (via `VoiceWorkerModule`, never `AppModule`).
- Low-level `VoiceRoomsService.removeParticipant(channelId, identity, revokeTokenTs)` calls LiveKit
  `removeParticipant(room, identity, { revokeTokenTs })`. Only `ServerError` with `status === 404`
  and `code === 'not_found'` is treated as already absent; any other 404 or error throws. One attempt
  with a 3 s limit (`requestTimeout`). While voice is off it is not called at all (§10). No in-process retry loop and no tokens or secrets in logs.
- **Cutoff:** every execution attempt uses a fresh database clock cutoff
  `floor(extract(epoch from clock_timestamp())) + 1`, not the historical `created_at`. LiveKit
  refuses a cutoff older than 60 s, and Postgres `now()` is transaction start, which can predate a
  token signed while a removal waited on locks. A fresh cutoff is safe because a v2 operation only
  removes identity generation `N` (whose issuance ended before the removal committed) and bare
  identity when policy allows; a v2 operation never touches generation `N+1`.
- The processor skips a missing or already `completedAt` row, and reads `completed_at` again under the
  state lock: a second copy of a job that started before the first one committed must not end a call
  joined since (UL-565). All `completed_at` writes happen
  inside `withLockedBareRevocation` (under `voice_access_states` `FOR UPDATE`) with
  `COALESCE(completed_at, clock_timestamp())` — never outside state lock and never before required
  RPCs. The generation identity RPC (`v2:...:N`) runs before that transaction, outside locks, for rows
  of both protocols. A LiveKit that hangs fails there, with no lock held. `N` is always usable:
  `generation` is `NOT NULL` with `CHECK (generation >= 1)` and is copied from the locked state. Any error
  throws back to BullMQ without setting `completedAt`.
- Processor concurrency is `3` (`VOICE_ACCESS_CONCURRENCY`). Each bare step holds one database
  connection for the RPC and the cutoff wait (up to ~4 s) and the worker's pool has 10, shared with
  the outbox relay and every other queue: a LiveKit that hangs may take 3 of them, not all. Above 1,
  so the cutoff waits of one large removal still overlap. The price is speed: a removal from 100
  channels where the user has no access ends its last call after roughly 20–40 s (estimate). New
  tokens are refused from the commit on, whatever the queue does.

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
  `protocol_version = 1` revocations. A **v1 operation** removes
  `v2:<user>:N` outside the lock (§5), then in `completeBareUnderLock(row)` makes its bare
  skip-or-remove decision **exclusively on data read under the state `FOR UPDATE` lock**:
  - skip bare RPC (and write `completed_at` in the same lock-holding transaction) when
    `AccessService.canReadChannelFacts` is `true` on the facts read under that lock;
  - otherwise execute bare `removeParticipant` + `waitForBareCutoff` under the same lock and write
    `completed_at` before releasing it. The current generation plays no part: a user re-added and
    removed again has no access, so ending the bare session is right. A DB error reading the facts
    rolls back the tx before any RPC and throws to BullMQ for retry.
  - **No external `assertCanRead` or pre-lock `findState` is used in `execute` for v1 at all.** An
    external read's result can be stale by the time the worker takes `state FOR UPDATE`, and
    pending dedup means a second removal can arrive between that stale read and the lock without
    inserting another row (the failure fixed after review 3). Locked-only decision makes pending
    dedup safe: whichever committed removal was latest before the worker acquired the state
    lock is what `canReadChannelFacts` sees.
- **Stage 2 — `generation`:** precondition: every API replica that writes memberships or signs
  tokens has been replaced with the new version and old in-process retries have ended.
  - New tokens carry `v2:<lowerUserId>:<generation>`; new revocations are `protocol_version = 2`.
  - v2 execution **always** removes `v2:<lowerUserId>:<generation>` with a fresh cutoff (outside a DB
    transaction: this identity belongs only to ended generation `N` and is never re-issued for `N+1`).
  - v2 execution then handles legacy bare `<lowerUserId>` via **`completeBareUnderLock`** — a
    lock-protected gate, never an unconditional RPC:
    1. `withLockedBareRevocation` opens a transaction, locks only `voice_access_states` `FOR UPDATE`
       (§4), reads the access facts with a plain `SELECT`, and computes a fresh DB clock cutoff
       `cutoff = floor(extract(epoch FROM clock_timestamp())) + 1` (`S + 1`, end of second `S`) inside
       the transaction **after** the lock is held.
    2. It evaluates `AccessService.canReadChannelFacts` synchronously on those facts. If the
       user **currently has read access** (re-added, access restored during mixed rollout or after
       rollback to `legacy`), bare RPC is **skipped entirely** — no cutoff, no `pg_sleep` — and
       `completed_at` is set under the same state lock (v1 early-skip branches also go through this
       wrapper so `completed_at` is never written without the state lock).
    3. Only when `canReadChannelFacts` is **`false`**, the row is `forced`, or a session has ended and
       the participant is not a live one's (§3) does it call `removeParticipant` for bare
       identity with that cutoff **while still holding the state lock**. After the RPC succeeds it calls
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
      `voice_access_states` `FOR UPDATE` before `toJwt()`. While the worker holds state `FOR UPDATE`
      from membership check through bare RPC return, no new token of any identity can be signed.
      A token signed before the worker got the lock belongs to an access that the worker's facts
      show too, unless it has been removed since; a token signed after worker
      commits is signed after the bare `removeParticipant` RPC has already returned.
    - Every new-API re-grant path (`addProjectMember`, `acceptInvite`, workspace `acceptInvite`)
      takes `voice_access_states` row locks (`rotate` `ON CONFLICT DO UPDATE` or `record` `FOR UPDATE`)
      before committing re-add. If such a re-add commits after worker's bare step, it commits after
      worker's bare RPC already completed — so it never disconnects that permitted bare call. If it
      commits before worker acquires the state lock, worker's membership reads see the new
      membership rows and `canReadChannelFacts` returns `true` → bare is skipped. **Precondition of
      BOTH stages (§8):** no UL-767 voice worker may run while any pre-UL-767 API that
      bypasses locks is still serving requests.
    - **Why the post-RPC cutoff wait makes `nbf` and cutoff disjoint:** cutoff is `S + 1`. Every
      token signed before/during removal has whole-second `nbf <= S < cutoff` and is revoked. While
      the worker sleeps until DB clock `>= cutoff + 0.1` it still holds state `FOR UPDATE`,
      which blocks `rotate` (needed for new-API re-grant commit) and token
      signing. Any new token signed **after** locks are released therefore has
      `nbf = floor(API_now) >= cutoff` — it is **never** revoked by this cutoff (`nbf < cutoff` is
      false). This assumes NTP-synchronized clocks between API and Postgres hosts — an assumption
      LiveKit `nbf` vs server-clock verification already requires for token auth to work at all.
    - Holding the state lock across RPC + cutoff wait costs at most `~3 s RPC timeout + ~1.1 s sleep`
      (one more RPC of ≤ 3 s after a session has ended, §3)
      inside a `15 s` transaction timeout. A timed-out RPC rolls back without sleeping. Only the same
      user's re-add, second removal or token in the same channel waits for it.
  - Dual bare removal is therefore preserved exactly when it is safe and needed — when the user
    **still has no access** (pre-v2 bare sessions of an un-re-added user are disconnected and their
    bare tokens revoked). Token TTL alone does not prove a pre-v2 bare call ended, which is why the
    bare removal is kept for that case. Identity of generation `N+1` is never removed.
  - A leftover v1 operation (`protocol_version = 1`) executed by a worker follows the v1
    rules above regardless of the worker's current `VOICE_ACCESS_PROTOCOL` value.
    This is one more reason to drain v1 rows before stage 2 (§8): if an old API re-added the
    user without rotating, a late v1 row would also end their new `v2:<user>:N` call. They can rejoin.
- **Transition limitation (accepted explicitly):** bare identity cannot tell an old pre-v2 session
  apart from a new permitted bare session after re-add. Consequently, when a v2 bare removal finds
  that the user **has regained read access**, it intentionally **leaves any pre-v2 bare session of
  that user connected** rather than risk disconnecting their permitted call (same trade-off as v1
  skip). Only generation identities separate sessions precisely; v2 `v2:<user>:N` revocation is
  exact and unaffected by this trade-off.

### 8. Rollout and rollback rules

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

The procedure, with its commands and time limits, is only in `docs/prod-compose.md` ("Voice (LiveKit)"). The
rules it follows:

**Rollout:** migrate; replace all API replicas (`legacy`); when no pre-UL-767 API replica is left, replace the
worker; then switch to `generation`.

- The new worker starts only after the last old API replica, with its in-process `removeFromRooms` retries,
  has terminated. Until then revocations wait in Postgres.
- An old API can leave a removed user in a call, or with a valid token, without any record. So a LiveKit pause
  after the last old replica is gone is mandatory before `generation`. No check of rooms replaces it: LiveKit
  keeps renewing tokens while it runs.
- **LiveKit pause:** stopped for at least 12 minutes, then started. A stack that runs a
  pre-UL-767 API has voice off meanwhile, or it could sign a token and lose the removal. One that runs only
  UL-767 needs nothing. LiveKit v1.14.0 gives connected clients a
  new 10-minute token every 5 minutes (`refreshToken` in `roommanager.go`), only while it runs, and accepts a
  token for 1 more minute after it expires (`tokenLeeway` in its `protocol` module). Our own tokens live
  10 minutes too. A restart is not enough: the client comes back with its renewed token.
- **Voice off → on never has replicas of both kinds serving.** One with voice could sign a token while one without
  drops the removal. All API replicas are removed first, so the API is down for about a minute. On → off may
  roll, because a LiveKit pause follows after its end.
- `generation` is switched on only when no revocation is open. A row from the transition can carry the
  generation of a user whom an old API let in again without rotating, and would end their new v2 call (§7).
- A first rollout that fails after a new replica has served can leave removals that no worker runs. If only old
  replicas are left, a LiveKit pause ends those calls. If UL-767 APIs serve, a UL-767 worker must be deployed or
  the code rolled back, whatever the number of open rows is.

**Rollback:**

- **Config only (recommended):** `generation` → `legacy` on UL-767 images. Both modes execute every row the
  same way: the generation identity `v2:<user>:N`, then the locked bare step. So a removal after the flip,
  recorded as protocol 1, still ends a call that was started with a v2 token: nobody rotated since, so the row
  carries the generation of that call. The same holds while replicas of both modes run side by side.
- **To pre-UL-767 code, only if unavoidable:**
  - The UL-767 worker is removed before the first old API replica starts. It cannot run until the last UL-767
    replica is replaced, because a rolling deploy starts the new containers first.
  - LiveKit is always stopped before the old API serves, until 12 minutes after the last UL-767 replica is gone.
    The old code knows only bare identities, so it cannot end a v2 call, and nobody executes open rows. After
    the pause no earlier call or token is left, so nothing has to be drained first.
  - The old API works with its best-effort in-process `removeFromRooms` (accepted degraded mode).
  - Rows left open are executed after the next UL-767 rollout, which follows the rollout rules again.
- **Never drop the new tables or outbox rows on rollback** — durable pending state in Postgres is
  what makes pause-and-resume of voice workers lossless.

### 9. Two different Redis stores

- Losing the **app Redis** (BullMQ jobs and scheduler entries) is recovered from Postgres by §6:
  revocation rows remain uncompleted and get fresh jobs with the same `jobId`.
- Losing **LiveKit's Redis** (room state and token revocation list, non-persistent, TTL 11m10s) is
  **not** recovered by this mechanism: completed revocations do not run again. A removed user whose token is
  still valid could rejoin and stay, because LiveKit renews it. A LiveKit pause (§8) must follow.

### 10. Voice switched off (empty `LIVEKIT_*`)

"Off" means `VOICE_ROOMS` is `null` (`VoiceRoomsService.enabled`). The token endpoint answers 503, so
no token can be issued, and nothing could finish a revocation. While voice is off:

- `record` writes nothing: no state, no revocation, no outbox row;
- `rotate` still runs, so generations stay monotonic. Every re-grant gets a number that no earlier
  token carries, and a missing state row means that no token was ever issued for the pair;
- `execute` returns `skipped` and leaves the row open; `recover` returns at once. Rows recorded while
  voice was on stay pending without attempts or log lines.

When voice is on again, the recovery sweep of the worker retries the jobs of the open rows (or adds
them back) and they finish by the usual rules.

Not covered: someone who was in a call when voice was switched off and is removed while it is off.
A LiveKit server that keeps running keeps the call and renews its token until they hang up. When you switch
voice off, make a LiveKit pause (§8) once every API replica runs without `LIVEKIT_*`. When you switch it on,
remove all API replicas first (§8).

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
- Bare removal in the worker holds ONE row lock, the voice state of one user in one channel, for one
  LiveKit RPC (3 s limit) and the cutoff wait (≤ ~1.1 s). Generation identity `removeParticipant` runs
  outside any DB transaction. Nobody else in the channel waits: sends, read marks and other people's
  membership changes take no lock the worker holds.
- What does wait is a re-add, a second removal or an ended session of the **same person** in the same channel during
  that time, up to ~4 s for each such state (~7 s after a session has ended). Those transactions already hold the channel row (PRIVATE
  accept, remove and leave) or membership rows, so sends in that one channel can wait behind them for
  the same time. A LiveKit that already hangs does not cause this: the first call fails with no lock
  held. What remains is a hang that starts between the two calls of one job. Then up to 3 states (the
  worker's concurrency) stay locked for up to 3 s, once; the next attempts fail at the first call. A
  second removal that meets them can still reach Prisma's 5 s transaction limit; it rolls back whole
  and can be repeated.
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
  completed without RPC. The decision is made only from facts read under that lock.
- **Checking `assertCanRead` outside locks before an unconditional v2 bare RPC:** rejected — a user
  can re-add and obtain a bare token between the check and the RPC; a DB access re-check alone does
  not close that TOCTOU window. The check must be `canReadChannelFacts` on facts read with state `FOR
UPDATE` held until the bare RPC returns.
- **Locking the channel and membership rows `FOR SHARE` in the worker before the state lock:**
  rejected — every message send takes the channel row `FOR NO KEY UPDATE`, which conflicts with `FOR
SHARE`, so nobody could send in the channel during the RPC and the cutoff wait, and for as long as
  LiveKit does not answer. The locks add nothing: see the table in §4. Reading those rows after the
  state lock with a plain `SELECT` takes no lock, so it cannot invert the lock order.
- **Skipping a v1 bare removal because the generation has moved on:** rejected — it relied on the
  second removal having its own row, which is not so when that removal happened while voice was off
  (§10). Current access alone decides.
- **The session id in the LiveKit identity (UL-1098):** rejected — a removal would have to know and end
  every session's identity, one person would show twice in a room, and `legacy` would stay uncovered.
- **Storing generation inside the JWT client-visible response or changing REST contracts:**
  unnecessary — LiveKit `identity` is inside the opaque signed JWT; `packages/contracts` and web are
  untouched.

## Deferred / open questions

- Cleanup/retention job for very old `completed_at IS NOT NULL` rows: not needed for correctness. One
  must keep the rows whose `session_id` is still a live session (§3)
  (partial index keeps the pending scan small). Their processed outbox rows are deleted after 7 days
  (UL-901); recovery (§6) needs only the revocation row and its `job_id`.
- Measuring backfill duration and `EXPLAIN` on production-sized staging data: operational step before
  stage 1 deploy; writes to `channels` and `users` wait for its whole length (§2).
- Live LiveKit `v1.14.0` verification results and manual rolling/rollback exercise: to be recorded in
  the PR's test section by the verifier.
