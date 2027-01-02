# Notifications: types, timing and dedupe keys

This page is the one table every notification ticket takes its rules from (UL-340, TZ-NOTIF-08:
"which notifications go out immediately, which are deferred, and how not to flood the user with
identical ones"). A ticket that adds a source, a delivery channel or a center row takes the type
name, the recipients, the timing and the keys from here; it does not invent its own. A change to
a row is a change to this page first, in its own PR.

Background: `.planning/research/STACK.md` §5 (`Notification`, `NotificationPref`), §10 (BullMQ
jobs, the Idempotency column) and §11 (Notifications and the Telegram bot).

## How a notification is made

1. A source event arrives in the worker: an `outbox` row relayed by `outbox.relay` (mention, task
   events, thread replies), a GitHub delivery (`github.webhook`) or a scheduler job
   (`tasks.deadline`, `standup.remind`).
2. The handler works out the recipients, drops the actor (rule A1) and calls
   `NotificationService.notify()` once per recipient with the `type`, `entityType`/`entityId`, the
   `payload`, the `dedupeKey` and, for a digest, the `groupKey`.
3. `notify()` applies the level of the channel or its project (rule A4) and inserts the row. `UNIQUE(user_id,
dedupe_key)` makes a repeat a silent no-op (`createManyAndReturn` with `skipDuplicates`), never
   "find, then create". A row that was created adds a `notification.created` outbox event in the same
   transaction: the caller's when it passed one, else one of its own.
4. The row is the in-app notification. It always exists, whatever happens to external delivery
   (Linear and Zulip work the same way). External delivery (Telegram, later web push) is a
   separate `notify.deliver` step per channel that decides on its own and later (rules A5–A7,
   [Delivery outside the app](#delivery-outside-the-app)).
5. Once the rows are committed, the handler passes the ones it created to
   `NotificationEventsService.publishNew()`, which sends `notification:new` with the same item
   `GET /notifications` returns to the recipient's `user:{id}` room only. Never inside the
   transaction, and nothing for a duplicate. The event is best effort (at most once): an open
   client adds the item to its list and rereads the unread count, and a client that missed it reads
   both again when it reconnects.

**Immediate** means the row is written as soon as the source event is processed and external
delivery is enqueued at once (it may still wait for Do not disturb or working hours, rule A6).
**Digest** means events are collected for a fixed window and become one row per recipient.

## Reading

`PATCH /notifications/:id/read` is one atomic `UPDATE ... WHERE id = $1 AND user_id = $2 AND
read_at IS NULL`. The first writer commits `readAt`; a repeat answers the same body with that first
`readAt` and writes nothing. An id the user does not own answers `404`, because the user may not
see it. `PATCH /notifications/read-all` is one statement for rows with `createdAt <= upTo`; it
writes `readAt = upTo` and reports how many rows this request changed. `upTo` is the server's time
when it handles the request, not the moment of the click: a notification created after `upTo` stays
unread. So does one created at or before `upTo` whose transaction commits after that statement.

After a commit that changed rows, the api publishes `notification:read` to the recipient's
`user:{id}` room: `{id, readAt}` for one row or `{all: true, upTo}` for the cutoff. A repeat or a
read-all that changed nothing publishes nothing. The event is best effort (at most once), so the
client invalidates the list and the unread count on reconnect, and the tab that clicked passes the
answer of its `PATCH` to the same handler. Applying one read twice is safe: the loaded rows change
at once, and the badge is never counted by hand but reread from the server. After a read-all the
list is reread too, because `createdAt <= upTo` alone does not prove that a row was read.

A notification is deleted 90 days after it was made, read or not (UL-910,
[architecture.md](architecture.md#what-is-deleted-and-when)). An unread one leaves the count without
an event; the next read of the count is right.

## The table

| `type`             | Source event                                                                               | Recipients                                                                                                                                        | Timing               | `dedupeKey`                              | `groupKey`               | Telegram / push                |
| ------------------ | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ---------------------------------------- | ------------------------ | ------------------------------ |
| `mention`          | a message or thread reply whose text mentions `<@userId>`, on send or on edit (UL-234)     | each mentioned user who can read the channel (the `mentions` row exists)                                                                          | immediate            | `mention:<messageId>`                    | —                        | yes (closed channels: no text) |
| `task_assigned`    | the assignee of a task changes, including a task created with an assignee (UL-292, UL-283) | the new assignee                                                                                                                                  | immediate            | `assign:<taskId>:<assigneeId>:<eventId>` | —                        | yes                            |
| `task_blocked`     | a task becomes blocked (UL-305)                                                            | the task's assignee; no assignee, no notification                                                                                                 | immediate            | `block:<taskId>:<eventId>`               | —                        | yes                            |
| `task_due_soon`    | the hourly `tasks.deadline` scan finds `dueAt` within the next 24 hours (UL-309)           | the task's assignee at scan time; no assignee or a `DONE`-category column, no notification                                                        | immediate            | `due:<taskId>:<dueDate>`                 | —                        | yes                            |
| `review_requested` | GitHub `pull_request` with `action: review_requested` and a `requested_reviewer` (UL-323)  | the member linked to `requested_reviewer.id` (numeric GitHub id, not the login) who can see the PR (STACK §8); no link, no notification, no error | immediate            | `review:<pullRequestId>:<headSha>`       | —                        | yes                            |
| `thread_replies`   | a reply in a thread (UL-242)                                                               | the root author and everyone who replied in the thread before, who can still read the channel                                                     | digest, fixed 10 min | `thread:<rootMessageId>:<firstReplyId>`  | `thread:<rootMessageId>` | no (in-app only)               |
| `standup_reminder` | the `standup.remind` fan-out at the configured time (UL-372)                               | each active member of the config's project                                                                                                        | immediate            | `remind:<configId>:<localDate>:<userId>` | —                        | yes                            |

`type` is the shared list of names: the server writes it, the client maps it to a row view
(UL-341), `contracts` exports it as one enum. A new type is a new row here first. The client keeps
a fallback view for a type it does not know yet, so an older web or mobile build never breaks on
a newer server.

Keys use the ids the source event already carries, never the wall clock at processing time, so a
retried job, a second worker or a redelivered webhook computes the same key. A key is
`<prefix>:<id>[:<id>…]`, ASCII, at most 200 characters, with no user-visible text in it.

## Per type: what counts as "the same" notification

### `mention`

- One row per message per user: a message that mentions the same person twice, or is edited and
  still mentions them, gives one notification. An edit that adds a new person gives that person
  their first one.
- A mention inside a thread reply is a `mention`, immediately and separately; that reply is not
  counted again in the person's `thread_replies` digest (UL-347).
  Its `mentions` row has no `seq` (UL-841): a reply is not in the feed, so it moves neither the
  channel's mention badge nor `mention:new`. A standup answer mentions nobody.
- `payload`: `channelId`, `messageId`, `parentId` (for a reply), the author id and the
  `mentions.kind`. No message text: the center renders the preview from the message itself, so
  it shows the latest edit and nothing for a deleted message (rule A5).
- `entityType = MESSAGE`, `entityId = messageId`.

### All three `task_*` types

- An event can wait in its queue while the task changes, so the handler reads the task and the person
  again right before `notify()`. It writes nothing when the task is gone, when the recipient is no
  longer its assignee, or when they may not read it now (`project.task.read`; a deactivated account
  never may). A skip is final: it is logged with ids and keys, and not retried.
- A database error is not a skip: the job fails and runs again, three attempts with a growing pause
  like `mention.created`, and the dedupe key keeps it to one row.
- The stored payload is empty, but for the deadline of `task_due_soon`: `entityId` names the task, and
  a row outlives the person's access. The center resolves the key, the title and the link when the list
  is read (`NotificationItem.task`), so a renamed task shows its current title. For a task that is
  gone or that the reader may not read now, `task` and the actor are `null` and the payload is empty.
  The row keeps its place in the list and in the unread count, as for a hidden message.

### `task_assigned`

- `<eventId>` is the id of the `outbox` row that carried the assignment. It is stable across relay
  retries (`jobId = outbox.id`, STACK §10), and UL-292 already writes no event for a repeated
  request or for reassigning to the same person.
- A → B → A gives A two notifications: being handed the task back is news, and a retry still
  gives one. The answer to the UL-345 question is "two, and that is intended".
- Assigning a task to yourself notifies nobody (rule A1). The previous assignee is not notified
  in phase 11.
- `entityType = TASK`, `entityId = taskId`. `payload`: empty.

### `task_blocked`

- Blocked, unblocked and blocked again (with the same or another reason) is two notifications:
  each block is its own outbox event. Unblocking writes no event (UL-305) and no notification.
- The assignee who blocked their own task gets nothing (rule A1).
- Skipped when the task is not blocked any more by the time the event is handled.
- `entityType = TASK`, `entityId = taskId`. `payload`: empty. The reason is in neither the event nor the
  notification, on purpose: a copy would outlive the person's access to the project. It is read on
  the task's card.

### `task_due_soon`

- `<dueDate>` is the **UTC calendar date of `Task.dueAt`**, `YYYY-MM-DD`; not the scan date and
  not the user's local date. The user's time zone can change, and a key computed from it would
  change with it and send a second notice. The scan runs every hour and finds the same task about
  24 times; the key keeps it to one.
- The deadline moved to another day after the notice: a new key, so a new notice for the new
  deadline. Moved within the same UTC day: no second notice.
- Reassigned after the notice: the new assignee gets their own (the key is per user by the unique
  index). The actor rule does not apply: the actor is the scheduler.
- Skipped when, by the time the event is handled, the task is in a `DONE`-category column, has
  no deadline or one on another UTC date, or the deadline has passed: an overdue task is not "due
  soon". A deadline moved within the same UTC day is told as it is now: the scan announces a day once.
- `entityType = TASK`, `entityId = taskId`. `payload`: `dueAt` (the deadline the task had when the
  notification was made).

### `review_requested`

- `<pullRequestId>` is our `PullRequest.id`; `<headSha>` is `pull_request.head.sha` from the
  payload. A redelivered webhook (same or new `X-GitHub-Delivery`) has the same head, so it gives
  one notification. Requested, removed and requested again on the same head: one. Requested again
  after new commits (the usual "fixed, please look again"): a second one, which is what the
  author wants.
- A request for a team (`requested_team`) gives no notification in phase 11: teams are not
  linked to members.
- `review_request_removed` creates nothing and deletes nothing. If the request is gone by the time
  `notify.deliver` runs, external delivery is skipped (rule A5); the in-app row stays.
- The actor is the person linked to the webhook `sender` if they are a member of the workspace, else
  nobody: the row then says "You were asked for a review". Rule A1 still runs, although GitHub does
  not let a person request their own review.
- `entityType = PULL_REQUEST`, `entityId` is `<pullRequestId>`, and `payload` is empty (UL-346). The
  number, the title, the repository and the address are read with the row, for whoever passes
  `AccessService.canSeeRepo` at that moment (ADR-0011): a copy in the row would outlive the right to
  see it.
- The row is written in the transaction that records the event, and only if the person is asked for a
  review after it: a request that arrives after its removal or after the review itself gives none,
  also when the review came before we had any record of the pull request. One that a push overtook
  gives one, with its own head. One case stays: a removal of the same second that overtakes its
  request does not stop it. GitHub's times are whole seconds, so a request taken back cannot be told
  from one made again, and one notification too many is better than a missed one.
- A closed, merged or draft pull request gives a row too: GitHub allows the request. Telegram skips a
  closed or merged one as `outdated`.
- A request from before the repository was connected gives none, also when GitHub sends it again
  later. Nor does one of a repository that is not connected, or whose installation is suspended.

### `thread_replies` (the only digest)

- A reply writes a `thread.reply.created` outbox event in its own transaction. The first one starts
  a **fixed 10-minute window** for the thread: one delayed job for everybody in it, because who
  they are and what each has seen is only known when the window ends. The job goes to
  `notify.digest` with `deduplication: { id: 'thread:<rootMessageId>', ttl: 10 min }`, **without**
  `extend` and `replace`: later replies inside the window are dropped at enqueue time, and the
  window is never pushed further, so a lively thread still gives a notice every 10 minutes at most
  rather than never. The job data carries `firstReplyId`.
- The job's `delay` is 10 minutes **and 5 seconds**. While the deduplication key lives a reply is
  dropped; the job reads the thread after the key is gone, so no reply falls between two windows.
- When the job runs, the worker reads the thread from one hour before `firstReplyId` on: events can
  be handled out of order, and a window's job can be lost. The recipients are the
  root author and everyone who wrote a reply in the thread, a deleted one too, if they can read the
  channel at that moment.
  For each it counts the replies that are not deleted, are not their own, do not mention them
  (those were already a `mention`), and came after what they have seen: their own last reply in the
  thread, deleted or not, and the last reply of their previous digest (`lastThreadSeq`). If the count is 0: no row.
  Otherwise one row: "N new replies in a thread …".
- Three replies in 10 minutes give one notification. A fourth reply 11 minutes after the first
  opens a new window and, 10 minutes later, a new row with its own `firstReplyId` (UL-347
  question 3): a new row, not an edit of the old one.
- The `<firstReplyId>` of `dedupeKey` is the first reply this person's digest counts, not the one
  that opened the window: a repeated event can open a second window with the same reply, and its
  later replies must not be dropped as duplicates.
- Digests of one thread run one at a time: a job reads and writes in one transaction under an
  advisory lock of the thread, so the next one starts past the `lastThreadSeq` just written. Sending
  a reply does not wait for that lock.
- A mention leaves its reply out of the digest while its `mention` row exists, or for a minute after
  the mention was made (its job may still be running). A mention whose job failed for good is thus
  told of by the digest.
- Both jobs are tried 8 times over about 10 minutes. A window whose job is lost anyway is made up
  for by the next digest of the thread, if that opens within the hour; otherwise its replies are in
  no digest. For the same reason someone whose level goes back to `ALL`, the channel's or its project's, can be told
  of replies up to an hour older.
- A standup answer (UL-373) is a thread reply too, but it opens no window, is not counted and does
  not make its author a recipient: a standup day would otherwise notify the whole team.
- `groupKey = thread:<rootMessageId>` lets the center show or collapse the rows of one thread
  together; it is not part of uniqueness.
- In-app only: the spec sends to Telegram only standups, assignments, mentions and review
  requests (TZ-NOTIF-06), and thread chatter is what the digest exists to keep quiet.
- Why 10 minutes and not immediately: ten identical "new reply" notices are worse than seeing a
  reply 10 minutes late, and anything urgent in a thread is a mention, which is immediate.
- `entityType = MESSAGE`, `entityId = rootMessageId`, no actor. `payload`: `channelId`,
  `rootMessageId`, `count`, `firstReplyId` and `lastReplyId` (the first and last counted reply; the
  link opens the thread at the first), `lastThreadSeq`, `authorIds` (the latest three).

### `standup_reminder`

- The key is the one in STACK §10: one reminder per person per config per local day of the
  config's time zone, so a rerun of the scheduler job or a second worker gives one.
- No actor: the scheduler sends it.
- `entityType = STANDUP_RUN`, `entityId = runId`. `payload`: `configId`, `runId`, `projectId`,
  `localDate`, and `workspaceSlug` and `projectKey` for the link (they are not updated if the
  workspace slug changes later). No channel or message id: the thread's channel may become private
  later, so a client opens the day, which shows the thread only to who may read it.
- A job that runs after the day has ended in the standup's time zone (a long worker outage) still
  opens the day but reminds nobody.
- Members are the project's members when the job runs, without deactivated accounts; workspace
  admins outside the project get none. Someone added after the day's job ran gets their first
  reminder with the next run (a second job of the same day, a retry or a later start time, would
  still give them one).
- A switched-off standup, an archived channel or a lost author opens no day and reminds nobody.

## Rules for every type

**A1. The actor is never notified about their own action.** `notify()` takes the `actorId` and
returns without writing when it equals the recipient. The scheduler and GitHub events without a
linked sender have no actor. A test per source covers it.

**A2. One row per `(user, dedupeKey)`.** Repeats are absorbed by the unique index, not by a check
in code. External sends are absorbed by the state of the delivery row; the id of the `telegram.send`
job, `tg-<notificationId>`, only keeps it single while it waits (BullMQ allows no `:` in a custom id).
A digest is absorbed by BullMQ deduplication first and the unique index second. The index knows a key
while its row is stored, 90 days (UL-910).

**A3. The row is created even when nothing is sent outside.** Do not disturb, working hours, an
unlinked Telegram or a closed tab change only the external delivery, never the row.

**A4. Channel and project levels (UL-348, UL-349) apply to channel-scoped types only**, at `notify()` time:

| Effective level of the channel | `mention` | `thread_replies` |
| ------------------------------ | --------- | ---------------- |
| `ALL` (default)                | yes       | yes              |
| `MENTIONS`                     | yes       | no               |
| `NONE`                         | no        | no               |

The effective level is the first one the person has set, in this order (`effectiveLevel`, the only
place that knows it):

| Channel's own level | Project's level | Effective level   |
| ------------------- | --------------- | ----------------- |
| set                 | any or none     | the channel's     |
| none                | set             | the project's     |
| none                | none            | `ALL`, by default |

- "The channel wins" also when it is louder: `ALL` on a channel lets it through a project at `NONE`.
  So `ALL` is not the same as no level, and a level is removed with `DELETE`, not by choosing `ALL`.
- A direct message and a group belong to no project: only their own level or the default applies.
- There is no level of a workspace.
- The level is chosen here and only here; which delivery channels carry a notification (Telegram,
  push) is a separate setting.

`ALL` does not mean a notification for every message in the channel; unread counters cover that.
`task_*`, `review_requested` and `standup_reminder` are addressed to the person directly and are
not muted by a channel or project level: a project at `NONE` still tells of an assigned task. A level change does not touch rows that already exist.

A level governs notifications only: a muted mention is still stored, so the channel's mention badge
and unread counter do not change. The level is read when the notification is made, so a retried
job follows the level of that moment. A caller that notifies many people reads their levels
together (`NotificationService.channelLevels`). The level is kept in `NotificationPref` rather than on
`ChannelMember`, because a public channel can be read without a member row and projects have the
same setting. The row of a channel or project the user lost access to is kept, and applies again when
they get the access back.

**A5. The worker decides at the last moment.** Right before an external send (and before writing
a digest row) the worker re-reads the state and skips when: the row is already read; the source
is gone (message deleted, task deleted, review request removed); the user can no longer read the
source (`AccessService`); the user's settings now say no. The text is taken from the source at
that moment, so it is the latest edit. A skip is not an error and is not retried.

**A6. Quiet time delays, it never drops.** During Do not disturb or outside working hours (in the
user's IANA time zone) the external send is delayed to the next allowed moment (UL-358) and
re-checked by A5 when it runs. The row is visible in the center at once.

- The end of Do not disturb counts first, then the next working interval in `User.tz`. Settings and
  zone are those of the moment of each check; a job never carries them.
- The settings are read when the delivery is opened and again right before the send. A job that wakes
  inside a Do not disturb set later, or after the hours moved, waits again; that costs none of its tries.
- Quiet time that ends earlier counts too: Do not disturb cleared or shortened, other hours, another
  zone. The change writes a `quiet_time.changed` outbox event with it (the same value saved again
  writes none), and the worker moves what is held within a few seconds.
- What one person's quiet time held is planned one by one, at times 1.5 seconds apart: Telegram takes
  about one message a second in a chat. Every held message has a time of its own, however many there
  are: 1000 of them take 25 minutes. That is the plan. The calls have a pace of their own, which also
  holds when several are due at once after an outage ([telegram.md](telegram.md#pace)). As a rule the
  oldest goes first; two that were made at the same moment may change places. There is no
  summary message instead. What was read in the center meanwhile is not sent.
- Waiting for quiet time to end is not lateness: nothing is dropped for its age, also after a weekend.
- A `standup_reminder` waits like the rest, and is skipped when its day is over by then (A5). The
  standup's zone says when to remind, the person's quiet time when Telegram may speak.
- A push about a new message is not a notification row, and quiet time drops it instead (UL-724): a
  "new message" hours later is noise, and the unread counter keeps the message. See
  [Native message push](#native-message-push).

**A7. Closed channels and DMs never leak text outside.** For a private channel or a direct
message, Telegram and push get only "New mention in #channel" or "New mention in a direct
message" plus a deep link. Public channels may carry a short preview. Logs never carry message
text (TZ "Backend → Code quality").

In the center a `MESSAGE` row whose channel the person can no longer read keeps its place in the list
and in the unread count, but names neither the channel, the message nor the people: `message`,
`actor` and `groupKey` are `null`, `payload` is empty and `entityId` is an empty string (UL-884). The
stored row does not change, so all of it is back when the person gets the channel back. The live
`notification:new` is built by the same code.

A `standup_reminder` of a project the person cannot read now (`project.read`, the rule of the
standup page: a member, or a workspace owner or admin) is emptied the same way: `payload` is empty,
`entityId` is an empty string, `groupKey` and `actor` are `null` (UL-1068). It keeps its id, type
and read mark, and is full again with the access.

So is a `review_requested` of a repository the person does not see now (`canSeeRepo`, never in a
support session), and its `pullRequest` is `null` (UL-346). The row does not say what decides who
sees the repository. So a client empties every loaded row of this kind at once on `channel:removed`,
`project:removed` and `task:pull-requests:changed` with `taskKeys: null`, then reads the list again.
In Telegram it names the repository, the number, the title and the address of the pull request, also
of a private repository: it goes only to a person who sees the repository at that moment.

Those events are lost while a tab is offline, and nothing tells it afterwards whether there were any
([ADR-0001](adr/0001-realtime-protocol.md)). So after every connect the rows loaded before it are in
doubt, whatever their type, until a full read of the list asked after the connect succeeds (UL-1113).
Rows on screen stay for two seconds at most while that read runs, so an ordinary reconnect does not
blink; those of a closed center leave at once. If the read fails or takes longer, they leave the
browser's memory, and no live event has anything to bring back: the center is loading, or says that
the list could not be loaded. A read that fails while the socket is down takes them out too.

**A8. Telegram and push carry the same set of types.** Web push (UL-362, beyond the spec) follows
the Telegram column, the same quiet-time rule and the same text rule. Whether one user gets both
is their delivery settings, not a duplicate.

## Native message push

A new message in a direct message or a group goes to the phones of the other members without a
notification row, so the rules above do not govern it, apart from the level (A4) and the reading of
everything right before the send (A5). `shouldPush` (`apps/api/src/modules/push/should-push.ts`)
decides; [push.md](push.md#flow) describes the jobs. A mention in a channel is a `mention`
notification and takes the way of the next section.

The system setting `push.include_message_text` (on by default) decides whether the push carries the
start of the text, whatever the channel. Switched off, it still names the author and the place (the
title) and its ids, and the body is "New message" in the recipient's language (UL-1146). The worker
reads the setting as it builds each push, so a change holds for the next one, also for a job that
was already waiting; when the setting cannot be read, the text is left out. It does not touch
Telegram, which follows A7.

## Delivery outside the app

Telegram is the first channel (UL-356). It carries `mention`, `task_assigned`, `task_blocked`,
`task_due_soon`, `review_requested` and `standup_reminder`; a type without a Telegram text stays in the center.

1. The outbox relays `notification.created` to `notify.deliver`. When a bot is configured, the type has
   a text and the person has a linked chat, it writes one `notification_deliveries` row (`PENDING`) and
   adds the `telegram.send` job. In quiet time `send_after` is its end and the job is delayed until then
   (rule A6). A repeat of the event finds the row and only makes sure of the job.
2. `telegram.send` reads everything again (rule A5), builds the text (rule A7), then takes the row
   (`PENDING` → `SENDING`) in one conditional `UPDATE` and calls Telegram at once. The `UPDATE` also
   requires that the notification is still unread, the chat still linked, and Do not disturb, the hours
   and the zone still the ones quiet time was checked with. If not, the run starts over. Before the
   `UPDATE` it asks for a turn (UL-357, [telegram.md](telegram.md#pace)). Without one, as the bot is
   paused or a message has just gone to this chat, the job waits: the row stays `PENDING` with its
   `send_after`, so that wait counts as lateness, and costs no try.
3. A change of quiet time (`quiet_time.changed`) gives every held row of that person its new time, and
   moves its job. Whoever puts a job to sleep reads the settings once more after it, and the send step
   also its row, so a change made in that moment is not missed. If that read fails, a `reschedule` job is
   left to repeat it. In that rare case, or when a worker dies in it, a job with less than 40 seconds to
   sleep sleeps them out.

| State     | Meaning                                                                                                                                                                                                                                                                                                                 |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PENDING` | Waits for its job, for the end of quiet time, for its turn, or for the next of its 5 tries                                                                                                                                                                                                                              |
| `SENDING` | The call was started                                                                                                                                                                                                                                                                                                    |
| `SENT`    | Telegram took the message                                                                                                                                                                                                                                                                                               |
| `SKIPPED` | Nothing to send any more; `skip_reason` says why: `read`, `not_linked`, `deactivated`, `source_gone`, `no_access`, `outdated`, `too_old`, `no_template`, `no_bot`, `blocked` (the bot is blocked or the chat is gone; the link is removed)                                                                              |
| `FAILED`  | `gave_up`: Telegram refused every try, or the row waited for more than a day past `send_after`. `unknown_outcome`: the call was started and its end is not known (a timeout, a cut connection, a 5xx answer, a worker that died): not made again. `rejected`: Telegram does not take this message (400): not made again |

**At most one message.** The Bot API has no idempotency key, so a call without an answer may have
delivered. It is not repeated: the row in the center is still there, and a message that comes twice is
the worse mistake. Only a call that surely delivered nothing is tried again: Telegram refused it (4xx,
but see [its answers](telegram.md#answers-of-telegram-ul-357)), or no connection was made. A 5xx answer
tells nothing: the Bot API server also gives it to a message it was already sending. When the answer
comes after the row ended `unknown_outcome`, the row follows it: `SENT`, or `PENDING` for the next try.

| The worker stops…                                | What the person gets                           |
| ------------------------------------------------ | ---------------------------------------------- |
| before the row is taken                          | one message: the job runs again                |
| after the row is taken, before the call          | no message; the row ends `unknown_outcome`     |
| after Telegram took it, before the row is `SENT` | one message; the row ends `unknown_outcome`    |
| two workers have the same row                    | one message: only one `UPDATE` finds `PENDING` |

`outdated` is what the center still lists and a phone need not ring for: an edit took the mention out,
the task has another assignee, is not blocked any more, is done or has another deadline, the review is
not asked for any more, is given, or its pull request is closed, or the day of the standup is over.

**The sweep** runs every minute. A `PENDING` row two minutes past `send_after` whose job is gone gets
a new one; a waiting job, or one between two tries, is left alone. A job that still sleeps for longer
than any pause between tries is woken: a worker died after it moved the row and before the job. Not so
one that waits for its place in the chat: its last run began after `send_after`. `SENDING` for two
minutes ends `unknown_outcome`, and `PENDING` for more than a day past `send_after` `gave_up`.

**Only new notifications.** Nothing is sent for one that has no event, so for none made before this was
deployed, and an event more than a day old is dropped. A worker of an older version writes no event,
and leaves the events it finds in the outbox for a newer one.

Deliveries are deleted with their notification. Logs name the notification and the state only.

## Not in phase 11

STACK §11 also names DMs as immediate and reactions, CI results and task field changes as batched.
No phase 11 ticket builds them; a DM already shows as unread in the sidebar. When one is added, it
gets a row in the table above first. PR opened, CI result and merge go to the project's notify
channel as one edited message per PR (STACK §8), not to personal notifications.
