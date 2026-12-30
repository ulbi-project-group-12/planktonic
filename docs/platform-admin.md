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

## Index a channel for the AI search

Set the `EMBED_*` variables on a server only once every api and every worker there runs a version with
UL-389. An older api leaves the text of a deleted or edited message in the index, and an older worker
can drop the job that builds the windows around it again. See
[after a rollback](#after-a-rollback-to-a-version-without-ul-389) if the versions did mix.

The same CLI queues the indexing of one public or private channel (UL-387):

```bash
docker compose exec api node dist/cli.js ai reindex-channel <channel id> --reason "UL-600: pilot"
```

The command writes an outbox row and an audit record (`ai_index.reindex_channel`, the channel in
`target_id`) in one transaction. The worker does the work in the background, sends message text to the
embedding provider and logs how the job ended, with its counts unless it failed:

- `DONE`: every message up to `upToSeq=N` was checked and is indexed. Newer ones may be in the index
  too, so N is no upper bound of what was sent. When a message the job had already passed was edited or
  deleted meanwhile, its old text is gone from the index, but the windows around it may still wait for
  a job of their own. A message longer than 2000 characters is cut to that length, and the rest of it
  is not in the index. An empty index is normal for a channel without text.
- `PARTIAL`: `refused=N` pieces of text got no usable answer, or `unsettled=N` changed at every try, or
  a worker with another model wrote rows meanwhile. The rest is indexed. Run the command again. Every
  run sends the refused pieces again, and they count against the daily limit (`AI_SHARED_EMBED_TPD`)
  each time, so do not repeat it when the log shows the same pieces refused for the same reason.
- failed: pieces were refused and nothing of the channel is indexed with the current model, or 20 were
  refused on one page of 50 windows. Look at the worker's log first: the lines with
  `no usable vector for the chunks` name the pieces and the reason: the HTTP status when the request
  failed, or what was wrong with the answer, such as `no_direction` for a vector of zeros. The same
  reason for all of them points to `AI_EMBED_MODEL` or the provider; otherwise the texts
  themselves may be at fault. Run the command again once the cause is gone.
- `SKIPPED`: the channel was deleted meanwhile.
- `DISABLED`: the worker saw AI switched off (`ai.enabled`) while the job ran. It makes no more calls;
  text that earlier calls sent stays sent. When it had seen that before the job started, or the
  `EMBED_*` variables are missing, nothing is sent and no line with counts is logged. Run the command
  again later.

Switching AI off normally reaches the worker within 2 seconds, through Redis. If that notice is lost,
the worker can go on sending for up to 60 seconds: its copy of the system settings counts for that long
after it was read. When the copy is older and cannot be read again, the job waits and sends nothing
(`nothing more is sent` in the log).

A deleted message, or the old text of an edited one, leaves the index at once. The worker builds the
windows around a new, edited or deleted message by itself, half a minute later or more (UL-388). If AI
was off then, run the command for the channel once it is on.

The command does not index the replies in threads (UL-390). The worker does that by itself after a reply is
sent, edited or deleted, but only for a part of the thread:

- a change among the first 200 replies, or of the message the thread hangs on, builds the first 200 replies;
- a change of reply 201 or a later one builds only its own block of 20 replies.

So an older thread of up to 200 replies gets into the index whole with its next change. In a longer one,
the blocks that no change builds stay out of the search until the command covers threads (UL-1089). The
same holds for every thread after a change of the model.

Running the command twice is safe: windows that did not change are not sent again.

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

The run compares every window with the live messages. It deletes the rows whose text is gone, replaces
the changed ones and builds what a dropped job left out; what did not change is not sent again. The
old text is out for certain only when the job has ended `DONE` or `PARTIAL`: a changed row stays until
its new text has been sent. A run that ends `DISABLED` or fails proves nothing, so run it again.

All of that is about the windows of a channel. The command never touches the rows of threads (UL-390), so
an old text can stay in them. After you have taken the list above, and also once only the newer version
runs, delete them for all channels: nothing in a row tells whether an old api left it behind.

```sql
DELETE FROM ai_chunks WHERE source_type = 'THREAD';
```

The search does not find the threads until they are built again. A thread of up to 200 replies comes back
whole with its next reply, edit or deletion. In a longer one, a change among the first 200 replies or of
the message the thread hangs on brings back those 200, and a later reply only its own block of 20. All the
rest comes back only by the command, once it covers threads (UL-1089).

## Locally

With `pnpm services:up` and the root `.env`, after `pnpm --filter @app/api build`:

```bash
pnpm --filter @app/api cli platform-admin list
```
