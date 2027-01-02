# Platform admin: the server CLI (UL-543)

The platform admin role (`users.platform_role = PLATFORM_ADMIN`, [ADR-0007](adr/0007-platform-admin.md))
is granted and revoked **only** from the command line of the api image, by someone with shell
access to the server. There is no "first registered user is the admin", no env variable and no
button in the interface: those are a race on an open instance or a secret in the environment.

```bash
docker compose exec api node dist/cli.js platform-admin <command>
```

Run it in the stack's clone (`/opt/app/prod` or `/opt/app/staging`, see
[server-setup.md](server-setup.md)), where `COMPOSE_FILE` in `.env` already names the stack's
files. The command uses the container's own environment, so it reaches the same database as the
api. It opens no port and needs no Redis.

## A separate account

A platform admin is a **separate account** with no other role: no workspace, project or channel
membership. It does not create workspaces, accept invites or write messages; the person keeps
their working account for that. So, to make someone an admin:

1. They register a **new** account in the app with an address used only for administration.
2. They confirm the address from the letter.
3. They turn on two-factor authentication in the account settings.
4. You run `grant` with that address.

## Commands

| Command                                              | What it does                                                                                                                                                                                       |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `platform-admin grant <email> [--reason <text>]`     | Gives the role. Refused unless the account is active, the address is confirmed, 2FA is on and it has no membership anywhere.                                                                       |
| `platform-admin revoke <email> [--reason <text>]`    | Takes the role away. The next request of that user is checked without it.                                                                                                                          |
| `platform-admin reset-2fa <email> [--reason <text>]` | Turns 2FA off for a platform admin who lost the authenticator (secret, recovery codes and pending sign-in challenges go). The role stays; the admin area stays closed until they set up 2FA again. |
| `platform-admin list`                                | Prints every platform admin: email, name, 2FA, deactivation date, id.                                                                                                                              |
| `help`                                               | Prints the usage.                                                                                                                                                                                  |

The email is matched case-insensitively. `--reason` is free text kept in the audit record; give
one (a ticket, who asked).

```bash
docker compose exec api node dist/cli.js platform-admin grant ops-admin@example.com --reason "UL-600: on-call admin"
docker compose exec api node dist/cli.js platform-admin list
```

`reset-2fa` works on platform admins only: per ADR-0007 §4 an admin's 2FA is turned off from the
CLI and nowhere else, and an ordinary user's 2FA is reset from the admin area.

## Exit codes and errors

| Code | Meaning                                                                    |
| ---- | -------------------------------------------------------------------------- |
| `0`  | Done.                                                                      |
| `1`  | Refused (the reason and what to do are on stderr) or failed (no database). |
| `2`  | Wrong usage: unknown command, missing or extra email, unknown option.      |

A refusal prints `error [<code>]: <sentence>` and, when there is one, a hint on the next line:

| Code                                    | Why                                                        |
| --------------------------------------- | ---------------------------------------------------------- |
| `platform.user_not_found`               | No account with that email: they register first.           |
| `platform.user_deactivated`             | The account is deactivated.                                |
| `platform.email_not_verified`           | The address is not confirmed.                              |
| `platform.two_factor_required`          | 2FA is off.                                                |
| `platform.admin_has_no_workspace_roles` | The account is a member somewhere: use a separate account. |
| `platform.already_admin`                | `grant` on an admin.                                       |
| `platform.not_admin`                    | `revoke` or `reset-2fa` on a user who is not an admin.     |
| `platform.two_factor_not_enabled`       | `reset-2fa` on an admin whose 2FA is already off.          |

Nothing is written when a command is refused.

## Audit

Every command, `list` included, writes one row to `audit_log` in the same transaction as its
change: `actor_kind = CLI`, the container's host name and OS user in `meta.host` and
`meta.osUser`, the user in `subject_user_id` and `target_id`, the role or 2FA state in `before`
and `after`, and `--reason` in `reason`. Actions: `platform_role.grant`, `platform_role.revoke`,
`two_factor.reset`, `platform_role.list`. If the record cannot be written, the change rolls
back. Refusals are not recorded.

## Concurrency

`grant` locks the user row (`SELECT … FOR UPDATE`) before it checks memberships and 2FA, the same
lock that accepting an invite and creating a workspace take (ADR-0007 decision 1.3). A `grant` and an invite accepted at the same moment run one after the other: either the
membership exists and `grant` refuses, or the role is set and the invite is refused.

## Ban, unban and sign-out of a user (UL-565)

`POST /admin/users/:userId/ban`, `/unban` and `/sign-out` take a `reason` of 3 to 500 characters and
need Admin Mode. Another platform admin answers `403 admin.user_protected`: revoke the role with the
CLI first. In the web admin these are the buttons on a user's card (`/admin/users/<id>`); a platform
admin's card has none.

A ban sets `users.deactivated_at` and `deactivation_reason`. In the same transaction it revokes every
session, ends support sign-ins into the account, drops started sign-ins (reset links, sign-in links,
second-factor steps), cancels a started two-factor recovery, queues the end of calls and writes the
audit row. After the commit it closes the sockets on every replica and cancels unfinished AI requests.
The socket disconnects are also in the outbox, so they happen even if the api stops right after the
commit.

Each of the three asks for the admin's rights again inside its transaction, with the admin's row and
session locked: the role, the second factor, the session and Admin Mode. One of them lost while the
request waited gives the usual refusal of the admin routes, and nothing is written.

The letters about a ban (with the reason) and an unban are written to the outbox in the same
transaction and sent by the worker (queue `account.letter`), retried for about four hours while mail
is down. The job holds the user id and the audit id only. A letter that is no longer true is skipped: a
ban letter goes out only while that ban holds, an unban letter only while the account is open. So
someone banned and unbanned within moments may get only the second one.

- A sign-out ends the sessions, support sign-ins and calls and leaves the account open: the person can
  sign in and join a call again. With `VOICE_ACCESS_PROTOCOL=legacy` one who joins within the moment
  before the job runs is disconnected once more (ADR-0010 §3).
- Memberships and roles stay, and a banned member can be removed from a workspace, a project and a
  PRIVATE channel like any other one, by the same people (UL-1097). The member lists hide them; with
  `?includeBlocked=true` whoever may remove them gets them marked `blocked`, and anybody else the usual
  answer, so nobody else learns of the ban (UL-1106). One exception: a workspace admin also gets a
  banned owner in the workspace list, though they cannot remove one. A workspace whose only owner is
  banned keeps working; the next section says how it gets another owner.
- Scheduled messages that come due during the ban become `FAILED` and are not sent by an unban.
- Sign-in answers `403 auth.account_blocked`, and only after a proven identity (password, passkey or an
  external account). A wrong password, a password reset and a sign-in link answer as for any address.
- Repeating a ban changes and records nothing, but closes sockets and cancels AI requests again.
- Audit actions: `admin.user.ban`, `admin.user.unban`, `admin.user.sign_out`. `meta.mailSent: false`
  means mail was off on this server and no letter was queued. Logs hold ids only, never the reason.

## Hand over a workspace whose owner is blocked (UL-1097)

`POST /admin/workspaces/:workspaceId/ownership` with `{ userId, reason }` makes an active member of the
workspace its owner; the former owner becomes an admin. It needs Admin Mode and a reason of 3 to 500
characters, and asks for the admin's rights again inside the transaction, like a ban. There is no
button in the web admin yet.

- It works only while the account of the present owner is blocked. Otherwise it answers
  `409 admin.workspace_owner_active`: an owner who can sign in transfers the workspace themselves.
- The owner's row stays locked from that check to the commit, and an unban needs the same row. Of the
  two at the same moment, either the unban wins and the owner keeps the workspace, or the transfer wins
  and the account opens as an admin's. An unban after a transfer does not give the workspace back.
- The new owner must be an active member: `404 workspace.member_not_found`. When the owner changed while
  the request waited, the answer is `409 workspace.member_changed`; read the workspace again.
- Naming the present, active owner answers `200` and changes and records nothing, so a repeat is safe.
- The platform admin gets no role in the workspace.
- Audit action: `admin.workspace.ownership_transfer`, with the ids of both owners and the reason. Both
  people get the `workspace:changed` event; no letter is sent.

## End a mistaken pause of the AI provider (UL-848)

`POST /admin/ai/gate/release` with `{ key, reason }` ends the pause that the provider's last 429 asked
for. `key` is `chat:shared` (answers and summaries) or `embed:shared` (the search index). It needs Admin
Mode and a reason of 3 to 500 characters, and asks for the admin's rights again inside the transaction
of its first record, like a ban. There is no button in the web admin yet.

- Use it when the pause is wrong, for example a `Retry-After` of a day for a limit of a minute. If the
  provider still refuses, its next 429 pauses the key again; nothing else happens.
- The answer tells what was ended (`pauseMs`, `daySpent`) and how many waiting jobs were woken (`woken`).
- The counted requests of the day stay. When our own daily limit is used up, raise `ai.shared_limits`
  instead: the waiting jobs wake at once.
- A repeat, or two admins at once, is harmless: each ends what is left, and has records of its own.
- `503 service.unavailable` means that Redis did not answer: send it again.
- The audit journal gets two records. `admin.ai_gate.release_requested` (who, the key, the reason) is
  stored before Redis is asked; without it nothing is released. Then comes `admin.ai_gate.release` with
  the pause that was ended, or `admin.ai_gate.release_failed` when Redis did not confirm; in rare cases
  Redis has ended the pause all the same. Both name the first record in `meta.requestAuditId`. A
  request without a second record means that its outcome is not known.

## Choose the AI models (UL-951)

The models of the shared AI provider, in Admin Mode; the own provider of a workspace is not among them.
Every change needs a reason of 3 to 500 characters, asks for the admin's rights again inside the
transaction of its record, and answers with all models as they are then. There is no screen yet.

| Request                                 | Body                                                          | What it does                                                          |
| --------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------- |
| `GET /admin/ai/models`                  |                                                               | those that are on first, in their order, each with its breaker        |
| `PATCH /admin/ai/models/:id`            | `enabled`, `expected` (`enabled`, `disabledReason`), `reason` | switches a model; one that comes on is the last of the chain          |
| `PUT /admin/ai/models/order`            | `ids`, `expectedIds`, `reason`                                | orders the models that are on; both lists name all of them            |
| `POST /admin/ai/models/:id/breaker`     | `state`, `expectedManual`, `reason`                           | `open`: no request uses the model for 15 minutes; `closed`: again now |
| `POST /admin/ai/models/catalog/refresh` | `reason`                                                      | the worker reads the provider's catalog now                           |

- `expected…` is what the list showed. When another admin or the catalog sync has changed it since, the
  answer is `409 request.conflict` with the models as they are now, and nothing was changed. A switch or an
  order that is already as asked answers `200` and records nothing, so a repeat is safe.
- A model that costs money or returns no structured output (`blockedBy`) cannot be switched on:
  `409 admin.ai_model_unusable`. Only free models enter the catalog; one that began to cost money stays in
  the list, switched off.
- One request asks at most 3 models, so the first three places matter most.
- Switching the last model off does not stop the AI features: with no model on, requests go to the worker's
  default `AI_CHAT_MODEL`, without a breaker.
- Holding the only usable model open does hold them: requests wait and fail if it lasts past their time
  limit, 10 minutes for those a person waits for and 30 minutes for the rest, counted from the request.
- The catalog sync (every 6 hours) keeps the switch and the order of a model that stays. It switches off
  one that is gone, expires within a day or costs money, also when an admin had just switched it on.
- A refresh answers `202`; `queued: false` means that one is waiting or running already. `catalogSyncedAt`
  tells when it was done. It stays as it was when the provider's answer could not be used (the log of the
  worker says why) or when the worker's provider is not OpenRouter.
- A breaker that shows `unknown`: Redis did not answer. The list and the switches work, the breaker
  requests answer `503`.
- Requests that wait for overloaded models are not woken by closing a breaker; they ask when their time
  comes.
- Audit actions: `ai_model.enable`, `ai_model.disable`, `ai_model.reorder`, `ai_model.breaker` and
  `ai_catalog.refresh`. The last two are stored before Redis is asked. When it did not confirm, or another
  admin was quicker, a second record (`ai_model.breaker_failed`, `ai_catalog.refresh_failed`) names the
  first in `meta.requestAuditId`.

## Index a channel for the AI search

Set the `EMBED_*` variables on a server only once every api and every worker there runs a version with
UL-389. An older api leaves the text of a deleted or edited message in the index, and an older worker
can drop the job that builds the windows around it again. See
[after a rollback](#after-a-rollback-to-a-version-without-ul-389) if the versions did mix.

The same CLI queues the indexing of one public or private channel, its messages (UL-387) and all replies
in its threads (UL-1089):

```bash
docker compose exec api node dist/cli.js ai reindex-channel <channel id> --reason "UL-600: pilot"
```

The command writes an outbox row and an audit record (`ai_index.reindex_channel`, the channel in
`target_id`) in one transaction. The worker does the work in the background, sends message text to the
embedding provider and logs how the job ended, with its counts unless it failed. `threads=N` is the number
of threads the job has done, each with all its replies:

- `DONE`: every message up to `upToSeq=N`, and every reply a thread had when the job came to it, was checked
  and is indexed. Newer ones may be in the index too, so N is no upper bound of what was sent. When a
  message the job had already passed was edited or deleted meanwhile, its old text is gone from the index,
  but the windows around it may still wait for a job of their own. A message longer than 2000 characters is
  cut to that length, and the rest of it is not in the index. An empty index is normal for a channel without
  text.
- `PARTIAL`: `refused=N` pieces of text got no usable answer, or `unsettled=N` changed at every try, or
  a worker with another model wrote rows meanwhile. The rest is indexed. Run the command again. Every
  run sends the refused pieces again, and they count against the daily limit (`AI_SHARED_EMBED_TPD`)
  each time, so do not repeat it when the log shows the same pieces refused for the same reason.
- failed: pieces were refused and nothing of the channel is indexed with the current model, or 20 were
  refused on one page of 50 windows or about 50 blocks of threads. Look at the worker's log first: the lines
  with `no usable vector for the chunks` name the pieces and the reason: the HTTP status when the request
  failed, or what was wrong with the answer, such as `no_direction` for a vector of zeros. The same reason
  for all of them points to `AI_EMBED_MODEL` or the provider; otherwise the texts themselves may be at
  fault. Run the command again once the cause is gone.
- `SKIPPED`: the channel was deleted meanwhile.
- `DISABLED`: the worker saw AI switched off (`ai.enabled`) while the job ran. It makes no more calls;
  text that earlier calls sent stays sent. When it had seen that before the job started, or before it went on
  after a wait, or the `EMBED_*` variables are missing, nothing is sent and no line with counts is logged.
  Run the command again later.
- `PAUSED`: not the end. The job gives other jobs their turn about every 20 seconds and goes on by itself.

Switching AI off normally reaches the worker within 2 seconds, through Redis. If that notice is lost,
the worker can go on sending for up to 60 seconds: its copy of the system settings counts for that long
after it was read. When the copy is older and cannot be read again, the job waits and sends nothing
(`nothing more is sent` in the log).

A deleted message, or the old text of an edited one, leaves the index at once. The worker builds the
windows around a new, edited or deleted message by itself, half a minute later or more (UL-388). If AI
was off then, run the command for the channel once it is on.

The worker also builds the part of a thread around a new, edited or deleted reply by itself (UL-390). Threads
from before that version, and all of them after a change of the model, get into the index whole only with the
command. Run it once for every indexed channel after the update to a version with UL-1089. A line without
`threads=` comes from an older worker, which leaves the threads out: run the command again once every worker
has the newer version.

Tasks, decisions and standup answers are indexed by themselves too (UL-391, UL-392): the worker sends
their text to the embedding provider when a task is created or its title, column, blocked reason or
description changes, when a decision is saved or replaced, and when a standup answer is sent, sent again
or edited in its thread. A decision goes as content of its project, also when its source message was in a
private channel or has been deleted since. What that misses is for
[the command of the project](#index-a-project-for-the-ai-search).

Running the command twice is safe: windows and blocks of threads that are stored and did not change are not
sent again, but texts the provider refused are, by every run. If it stopped half-way, run it again: it sends
only what is missing.

After a change of `AI_EMBED_MODEL` or `EMBED_BASE_URL` everything has to be sent, and paid for, again;
until then the search does not find the old rows. Stop every worker with the old settings first, then
run the command for each channel. An old worker that still runs can overwrite new rows even after
`DONE`. If that may have happened, run the command once more after it has stopped.

Direct and group conversations are
refused (`ai_index.channel_not_indexed`), an unknown id too (`ai_index.channel_not_found`). Text that
somebody forwarded from such a conversation to a channel is not sent either, only the note on it. The
same goes for text whose source channel no longer exists; if it was indexed before that, run the
command for the channel it was forwarded to.

### After a rollback to a version without UL-389

This also holds for a deploy during which old and new versions ran side by side while something was
indexed. Messages that were edited or deleted through an old api still have their old text in
`ai_chunks`, and going back to the newer version does not remove it: deleting such a message again
changes nothing. Once every api and every worker runs the newer version, with AI switched on and the
`EMBED_*` variables set, run the command for every indexed channel. These are the channels
with rows and those the command was run for, as a small one may have lost its only rows:

```sql
SELECT channel_id::text FROM ai_chunks WHERE channel_id IS NOT NULL
UNION
SELECT target_id FROM audit_log WHERE action = 'ai_index.reindex_channel';
```

The run compares every window, and every block of 20 replies of a thread, with the live messages. It deletes
the rows whose text is gone, replaces the changed ones and builds what a dropped job left out; what did not
change is not sent again. The old text is out for certain only when the job has ended `DONE` or `PARTIAL`: a
changed row stays until its new text has been sent. A run that ends `DISABLED` or fails proves nothing, so
run it again.

The rows of threads need no step of their own any more. Only when the version you run now is older than
UL-1089 (its log line has no `threads=`), the command leaves them out: delete them with
`DELETE FROM ai_chunks WHERE source_type = 'THREAD';`, and run the command once the version is newer.

The command of a channel does not look at standup answers. Run
[the command of the project](#index-a-project-for-the-ai-search) for every project too: it compares every
answer with its reply. Only when the version you run now is older than UL-1093, which has no such command,
delete the answer rows that are older than their message:

```sql
DELETE FROM ai_chunks c
WHERE c.source_type = 'STANDUP_ANSWER' AND NOT EXISTS (
  SELECT 1 FROM standup_answers a JOIN messages m ON m.id = a.message_id
  WHERE a.id = c.source_id AND m.deleted_at IS NULL
    AND COALESCE(m.edited_at, m.created_at) = c.source_updated_at
);
```

This also takes the row of an answer whose last edit changed only its formatting. An answer without a row is
found again once it is sent again, its text changes, or with the command of the project. Until the old rows
are gone only the search uses the old text: an answer of the AI quotes the live one.

## Index a project for the AI search

Tasks, decisions and the answers of the standup have a command of their own (UL-1093):

```bash
docker compose exec api node dist/cli.js ai reindex-project <project id> --reason "UL-1093: after the update"
```

`SELECT id, key, name FROM projects;` lists the ids. An unknown or removed project is refused
(`ai_index.project_not_found`) and nothing is written. The command writes an outbox row and an audit record
(`ai_index.reindex_project`, the project in `target_id`). Run it once for every project:

- after the update to a version with UL-1093: what existed before is not in the index;
- after a change of `AI_EMBED_MODEL` or `EMBED_BASE_URL`, beside the command of each channel;
- after a rollback, or a deploy that mixed versions while something was indexed;
- after a column was renamed, or a task changed while AI was off or the provider was down for longer
  than the retries.

The worker goes through the tasks, then the decisions, then the answers, also the answers in a channel the
standup posted to before. A text that is stored already is not sent again, so a second run makes no call, except for
texts the provider refused, which every run sends again. A changed one is replaced, and a row whose source is gone is deleted. Each source that needs sending is at
least one request of its own, so a large project takes long under the provider's request limits
(`AI_SHARED_EMBED_RPM`); questions of users go first. The job keeps its place and goes on after a pause, a
failed call or a restart. A refused key (401), or another refusal of the request that
will not pass by itself, ends the job at once, without a retry: run the command again once the cause is
fixed.

The log line reads `project <id>: DONE tasks=N decisions=N answers=N …`. The three counts are of the whole
job; the others (`embedded`, `unchanged`, `deleted`) are of the last part of it. `DONE`, `PARTIAL`,
`DISABLED`, `PAUSED`, `SKIPPED` (the project was removed) and a failure mean what they mean
[for a channel](#index-a-channel-for-the-ai-search). A worker from before UL-1093 fails the job
(`no handler for the job reindex-project`): run the command again once every worker has the newer version.

## Locally

With `pnpm services:up` and the root `.env`, after `pnpm --filter @app/api build`:

```bash
pnpm --filter @app/api cli platform-admin list
```
