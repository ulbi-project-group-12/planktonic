import { z } from 'zod';
import { AiEtaMs, AiQueuePosition, AiRequestError, AiStatus } from './ai.js';
import type { ErrorCode } from './errors.js';
import { MentionKind } from './mention.js';
import { MessageResponse, MessageSeq, MessageTaskSchema, ThreadSummarySchema } from './message.js';
import { ReactionEmoji } from './reaction.js';
import { PresenceStatus } from './presence.js';
import { ReadSeq } from './read-state.js';
import { PinResponse } from './pin.js';
import { StandupLocalDate, StandupSummaryStatus } from './standup.js';
import { BoardPositionSchema, TaskKeySchema } from './task.js';
import { ThreadReplyResponse } from './thread.js';
import { ProjectKey } from './project.js';
import { WorkspaceSlug } from './workspace.js';
import { NotificationItem } from './notification.js';

/**
 * The realtime contract: how a client opens the socket, what the server sends over it and which
 * connection states a client shows (ADR-0001, UL-184). Api and web both import from here, so they
 * cannot drift.
 *
 * ## Opening the socket
 *
 * One Socket.IO connection per tab, on the page's own origin at {@link SOCKET_PATH}, opened only
 * while somebody is signed in. The client puts its access token into the handshake
 * ({@link SocketHandshakeAuth}) through socket.io's callback form, so every (re)connect sends the
 * token the tab holds at that moment:
 *
 * ```ts
 * io({ path: SOCKET_PATH, autoConnect: false, auth: (cb) => cb({ token: currentAccessToken() }) });
 * ```
 *
 * The server checks the token before the connection completes, exactly as it checks a REST
 * request: signature and expiry, a live session, an active account. Then it puts the socket into
 * its rooms itself — `user:{id}` and `session:{id}`. Channel events are addressed to the session
 * rooms of the channel's readers when they are sent (ADR-0006), so a client that sees `connect` is
 * signed in and already subscribed to every channel it may read; a client never names a room.
 *
 * A refused handshake reaches the client as `connect_error` whose `data` is
 * {@link SocketConnectErrorData}:
 *
 * | `data.code`           | Meaning                                         | What the client does                            |
 * | --------------------- | ----------------------------------------------- | ----------------------------------------------- |
 * | `auth.unauthorized`   | no token, or it is invalid, expired or revoked  | refresh the access token once, then reconnect   |
 * | `service.unavailable` | the server could not check or join right now    | retry later with backoff                        |
 *
 * Socket.IO does not retry a refused handshake by itself, so the retry is the client's job.
 *
 * The token is checked at the handshake only: a socket that is already connected outlives its
 * 15-minute access token, and a refreshed token is used from the next (re)connect on.
 *
 * ## Events
 *
 * Server → client: {@link ServerToClientEvents}. Client → server: {@link ClientToServerEvents},
 * transient signals only (`typing`, UL-240); every write that is stored goes over REST. The server
 * checks every client event on its own (STACK §4.6), not just the handshake, and drops one it does
 * not allow without an answer.
 */

/** The Socket.IO endpoint, on the same origin as the page and `/api`. */
export const SOCKET_PATH = '/socket.io';

/**
 * What the client sends in the Socket.IO handshake (`socket.auth`): the same access token it
 * sends as `Authorization: Bearer` over REST.
 */
export const SocketHandshakeAuth = z.object({
  token: z.string().min(1),
});

export type SocketHandshakeAuth = z.infer<typeof SocketHandshakeAuth>;

/** Why the server refused a handshake. Every code is an ordinary {@link ErrorCode}. */
export const SOCKET_CONNECT_ERROR_CODES = [
  'auth.unauthorized',
  'auth.email_not_verified',
  'service.unavailable',
] as const satisfies readonly ErrorCode[];

export type SocketConnectErrorCode = (typeof SOCKET_CONNECT_ERROR_CODES)[number];

/** The `data` of the `connect_error` a client gets when the server refuses its handshake. */
export const SocketConnectErrorData = z.object({
  code: z.enum(SOCKET_CONNECT_ERROR_CODES),
});

export type SocketConnectErrorData = z.infer<typeof SocketConnectErrorData>;

/**
 * The connection states a client shows (STACK §3.3). Transport state only, never server data.
 *
 * | State          | Meaning                                                                    |
 * | -------------- | -------------------------------------------------------------------------- |
 * | `connecting`   | the first connection of this sign-in is being opened                       |
 * | `connected`    | the socket is up and the data on screen is current                         |
 * | `syncing`      | the socket is up, a catch-up is still loading what was missed (ADR-0001 §5) |
 * | `reconnecting` | the connection was lost a moment ago and is being re-opened                |
 * | `offline`      | there is no connection: signed out, or an attempt has just failed          |
 *
 * The usual path is `connecting → connected`, and after a network loss
 * `connected → reconnecting → connected`, or `reconnecting → offline` once an attempt fails. In
 * `offline` the client keeps retrying in the background; the state stays `offline` until the
 * socket is back, so the indicator does not flicker between attempts.
 */
export const CONNECTION_STATES = [
  'connecting',
  'connected',
  'syncing',
  'reconnecting',
  'offline',
] as const;

export type ConnectionState = (typeof CONNECTION_STATES)[number];

/** Socket event names the server emits (STACK §3.4). One place, so api and web never drift. */
export const MESSAGE_NEW_EVENT = 'message:new';
export const MESSAGE_UPDATED_EVENT = 'message:updated';
export const MESSAGE_DELETED_EVENT = 'message:deleted';
export const CHANNEL_REMOVED_EVENT = 'channel:removed';
export const DIRECT_MESSAGES_CHANGED_EVENT = 'direct-messages:changed';
export const CHANNEL_CHANGED_EVENT = 'channel:changed';
export const CHANNEL_UPDATED_EVENT = 'channel:updated';
export const REACTION_CHANGED_EVENT = 'reaction:changed';
export const FILE_READY_EVENT = 'file:ready';
export const PRESENCE_CHANGED_EVENT = 'presence:changed';
export const THREAD_REPLY_NEW_EVENT = 'thread:reply:new';
export const THREAD_REPLY_UPDATED_EVENT = 'thread:reply:updated';
export const THREAD_REPLY_DELETED_EVENT = 'thread:reply:deleted';
export const PIN_ADDED_EVENT = 'pin:added';
export const PIN_REMOVED_EVENT = 'pin:removed';
export const READ_UPDATED_EVENT = 'read:updated';
export const MENTION_NEW_EVENT = 'mention:new';
export const TASK_CREATED_EVENT = 'task:created';
export const TASK_UPDATED_EVENT = 'task:updated';
export const TASK_MOVED_EVENT = 'task:moved';
export const TASK_PULL_REQUESTS_CHANGED_EVENT = 'task:pull-requests:changed';
export const BOARD_COLUMNS_CHANGED_EVENT = 'board:columns:changed';
/** Both directions: the client says it is typing, the server relays it to the other readers. */
export const TYPING_EVENT = 'typing';

/**
 * How often a client may send `typing` while its user keeps typing in one channel (STACK §4.5),
 * and how long a receiver shows the indicator after the last `typing` from that user. The window
 * is longer than the interval, so a steady typist never blinks out; an explicit "stopped" signal
 * is not needed (UL-240, UL-241): the receiver lets the indicator expire, and clears it at once
 * when that user's `message:new` arrives in the channel.
 */
export const TYPING_SEND_INTERVAL_MS = 3_000;
export const TYPING_EXPIRES_AFTER_MS = 5_000;

export const SCHEDULED_MESSAGES_CHANGED_EVENT = 'scheduled-messages:changed';
/** `project:added`: this user was added to a project and may now read its open channels and tasks. */
export const PROJECT_ADDED_EVENT = 'project:added';
/** `project:removed`: this user's membership in a project ended (UL-571). */
export const PROJECT_REMOVED_EVENT = 'project:removed';
/** `project:changed`: this user's role in a project changed (UL-572). Sent to `user:{id}` after the commit. The client refetches the project card and its member list, so the admin controls follow the new role without a reload. At most once and only a UI hint: every action is checked by the server. */
export const PROJECT_CHANGED_EVENT = 'project:changed';
export const WORKSPACE_CHANGED_EVENT = 'workspace:changed';

export const NOTIFICATION_NEW_EVENT = 'notification:new';
export const NOTIFICATION_READ_EVENT = 'notification:read';

/**
 * `message:new`: a message was committed in a channel the user may read. The server reads the
 * live sessions of the channel's readers after the commit and sends the event to their
 * `session:{id}` rooms (ADR-0006 and its amendment), so neither a user who lost access nor a
 * revoked session gets a later message. It carries the full message,
 * the same object the `POST` returns (STACK §4.3), so a client needs no follow-up request. The
 * sender's own sockets get it too: the client merges it with the `POST` response by `id` and
 * `clientMsgId` (UL-128, UL-185).
 */
export const MessageNewEvent = z.object({
  message: MessageResponse,
});

export type MessageNewEvent = z.infer<typeof MessageNewEvent>;

/**
 * `message:updated`: one of the channel's messages was edited and committed. Like `message:new`,
 * it is sent after the commit to the live sessions of the channel's readers, including the
 * sender's other sockets. It carries the full `MessageResponse` the `PATCH` returns, with the new
 * `body`, `editedAt` and incremented `version`, so the client replaces the cached row in place
 * without a refetch (UL-195, UL-460).
 */
export const MessageUpdatedEvent = z.object({
  message: MessageResponse,
});

export type MessageUpdatedEvent = z.infer<typeof MessageUpdatedEvent>;

/**
 * `message:deleted`: one of the channel's messages was soft-deleted and committed. Like
 * `message:updated`, it is sent after the commit to the live sessions of the channel's readers,
 * including the sender's other sockets. It carries the full tombstone `MessageResponse` the
 * `DELETE` returns: `body` is empty, `deletedAt` is set, `version` is incremented and the original
 * text is not present in the payload. The client replaces the cached row with this tombstone in
 * place, keeping order and scroll position (UL-196, UL-460).
 */
export const MessageDeletedEvent = z.object({
  message: MessageResponse,
});

export type MessageDeletedEvent = z.infer<typeof MessageDeletedEvent>;

/**
 * `channel:removed`: the user lost read access to these channels (removed from a private channel
 * or from the workspace), sent to `user:{id}` after the change commits (ADR-0006). The client
 * drops their cached feeds and refetches the channel lists and the open channel, which then answers
 * 404. Delivery is at most once and only tidies the UI: access itself is enforced by the server.
 * Leaving a private channel or a group conversation (UL-475) sends it to the leaver too.
 */
export const ChannelRemovedEvent = z.object({
  channelIds: z.array(z.uuid()).min(1),
});

export type ChannelRemovedEvent = z.infer<typeof ChannelRemovedEvent>;

/**
 * `direct-messages:changed`: a direct message of this workspace changed for its readers (UL-181):
 * it was created, or one participant left the workspace or came back, so the other one may or may
 * no longer write to it. Sent through `publishToChannel` of that DM after the commit, so it reaches
 * the live sessions of the participants who may read it at that moment only (ADR-0006). The client
 * refetches that workspace's direct-message list and the DM itself (its peer and whether it
 * accepts messages). Like every event it is at most once; the client also refetches the list on
 * every connect, and an open DM after a reconnect.
 * Groups use it too: on creation (UL-182) and when a participant leaves (UL-475), it reaches the
 * remaining participants, whose group list and open group refetch their participants and title.
 */
export const DirectMessagesChangedEvent = z.object({
  workspaceSlug: WorkspaceSlug,
  channelId: z.uuid(),
});

export type DirectMessagesChangedEvent = z.infer<typeof DirectMessagesChangedEvent>;

/**
 * `channel:changed`: what this user may do in a channel changed while they keep reading it (UL-464:
 * their channel role was granted or taken away). Sent to `user:{id}` after the commit (ADR-0006).
 * The client refetches that channel and its roster, so the admin controls appear or disappear
 * without a reload. At most once and only a UI hint: every action is checked by the server.
 */
export const ChannelChangedEvent = z.object({
  workspaceSlug: WorkspaceSlug,
  channelId: z.uuid(),
});

export type ChannelChangedEvent = z.infer<typeof ChannelChangedEvent>;

/**
 * `channel:updated`: a channel's name, description or archive state changed (UL-465: a
 * `PATCH …/channels/:channelId` committed). Sent through `publishToChannel` after the commit, so
 * it reaches the live sessions of everyone who may read the channel at that moment (ADR-0006) —
 * unlike `channel:changed`, which goes to the one user whose role changed. The client refetches
 * that channel and the workspace's channel lists, so the header, the sidebar and the composer
 * (disabled once archived) follow without a reload. At most once and only a UI hint.
 */
export const ChannelUpdatedEvent = z.object({
  workspaceSlug: WorkspaceSlug,
  channelId: z.uuid(),
});

export type ChannelUpdatedEvent = z.infer<typeof ChannelUpdatedEvent>;

/**
 * `reaction:changed`: someone put or took back a reaction and it committed (UL-247). Sent
 * after the commit to the live sessions of the channel's readers, the actor's other tabs included.
 *
 * It carries the message's full summary as counts, not a "+1": a client that missed an event is
 * corrected by the next one for that message. The summary has no `mine`, since the event goes to
 * every reader alike: a client keeps its own `mine` per chip and sets it for `emoji` from
 * `actorReacted` only when `actorId` is the reader (a change from another tab of theirs). A
 * repeated put or a take-back of a reaction that is not there changes nothing and sends nothing.
 */
export const ReactionChangedEvent = z.object({
  channelId: z.uuid(),
  messageId: z.uuid(),
  actorId: z.uuid(),
  emoji: ReactionEmoji,
  /** `true` for a put, `false` for a take-back. */
  added: z.boolean(),
  /**
   * Whether the actor has `emoji` on the message in `reactions`, read with the counts. A client
   * sets its own `mine` for `emoji` from this, not from `added`: the actor's other tab may have
   * changed it again before the counts were read.
   */
  actorReacted: z.boolean(),
  /** Every chip of the message after the change, in display order. */
  reactions: z.array(z.object({ emoji: ReactionEmoji, count: z.number().int().min(1) })),
});

export type ReactionChangedEvent = z.infer<typeof ReactionChangedEvent>;

/**
 * `typing` from the client: "my user is typing in this channel". Sent at most once per
 * {@link TYPING_SEND_INTERVAL_MS} while the user types (the server rate limit arrives with
 * UL-417). The server checks on every event that the user may post in the channel and that this
 * socket's session is still live; otherwise it drops the event silently. Nothing is stored.
 */
export const TypingRequest = z.object({
  channelId: z.uuid(),
});

export type TypingRequest = z.infer<typeof TypingRequest>;

/**
 * `typing` to the client: `userId` is typing in `channelId`. Relayed as `volatile` (a socket that
 * cannot take it right now simply misses it) to the live sessions of the channel's other readers
 * on every instance, never to the typing user's own sockets. Show it for
 * {@link TYPING_EXPIRES_AFTER_MS} after the last one; nothing is stored and nothing is caught up
 * after a client reconnect. Between replicas it rides the adapter's Redis stream like every
 * broadcast, so a replica whose stream reads stalled can still deliver one late once it resumes:
 * the indicator then shows for at most the expiry window, and that user's `message:new` clears it.
 */
export const TypingEvent = z.object({
  channelId: z.uuid(),
  userId: z.uuid(),
});

export type TypingEvent = z.infer<typeof TypingEvent>;

/**
 * `file:ready`: the worker settled an image attached to one of the channel's messages (UL-268):
 * `READY` once its previews exist, with its upright size, or `REJECTED` when it cannot be decoded.
 * Sent by the worker through `publishToChannel` after that commit, so it reaches the live sessions
 * of the channel's readers only (ADR-0006). On `READY` the client sets the attachment READY with
 * its size in the cached feed and asks for its links (`POST /files/sign`); on `REJECTED` it shows
 * the image as unavailable. At most once, like every event, though the worker sends it again when
 * a repeated job finds the image already settled: a client that missed it gets the status with the
 * message on its next read. An image settled before its message is sent gets no event.
 */
export const FileReadyEvent = z.discriminatedUnion('status', [
  z.object({
    channelId: z.uuid(),
    messageId: z.uuid(),
    fileId: z.uuid(),
    status: z.literal('READY'),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  z.object({
    channelId: z.uuid(),
    messageId: z.uuid(),
    fileId: z.uuid(),
    status: z.literal('REJECTED'),
  }),
]);

export type FileReadyEvent = z.infer<typeof FileReadyEvent>;

/**
 * `presence:changed`: a user went online (their first socket opened) or offline (their last socket
 * closed and the grace period passed without a new one) (UL-237, STACK §4.5). Sent to the
 * `user:{id}` rooms of everyone who shares a workspace with that user at the moment of sending,
 * the user included, so it follows workspace membership without rooms that would have to change
 * while a socket lives (ADR-0006). One event per change, whatever the number of shared
 * workspaces. Never sent for a second tab or a reconnect within the grace period.
 *
 * At most once: after every `connect` the client reloads the snapshot
 * (`GET /workspaces/:slug/presence`, presence.ts) instead of trusting the events it may have missed.
 */
export const PresenceChangedEvent = z.object({
  userId: z.uuid(),
  status: PresenceStatus,
});

export type PresenceChangedEvent = z.infer<typeof PresenceChangedEvent>;

/**
 * `thread:reply:new`: a reply was committed in a thread of a channel the user may read (UL-245).
 * Sent like `message:new`: after the commit, through `publishToChannel`, to the live sessions of
 * the channel's readers, the sender's other sockets included. It carries the full reply the `POST`
 * returns and the root's thread summary as of that commit, so a client patches the open thread and
 * the root's thread line in the feed without a request. Summaries of concurrent replies may arrive
 * out of order: a client keeps the one with the greater `replyCount` (it never goes down). The
 * root is `reply.parentId`. A retried `POST` publishes nothing.
 */
export const ThreadReplyNewEvent = z.object({
  reply: ThreadReplyResponse,
  thread: ThreadSummarySchema,
});

export type ThreadReplyNewEvent = z.infer<typeof ThreadReplyNewEvent>;

/**
 * `thread:reply:updated` / `thread:reply:deleted`: a reply was edited or soft-deleted and committed
 * (UL-245). Sent like `message:updated` / `message:deleted`, with the full reply the `PATCH` or
 * `DELETE` returns (a tombstone for a delete). The root's summary does not change: `replyCount`
 * counts issued numbers, tombstones included, and the recent repliers are refreshed with the feed.
 * A client replaces the cached reply in place unless it holds a newer `version`.
 */
export const ThreadReplyChangedEvent = z.object({
  reply: ThreadReplyResponse,
});

export type ThreadReplyChangedEvent = z.infer<typeof ThreadReplyChangedEvent>;

/**
 * `pin:added`: a message of the channel was pinned and the pin committed (UL-249). Sent after the
 * commit to the live sessions of the channel's readers, the pinner's other sockets included, like
 * `message:new`. It carries the same `PinResponse` the `PUT` returns. A repeated pin of a pinned
 * message changes nothing and sends nothing.
 */
export const PinAddedEvent = z.object({
  pin: PinResponse,
});

export type PinAddedEvent = z.infer<typeof PinAddedEvent>;

/**
 * `pin:removed`: a pin of the channel was removed by an unpin (UL-249), after the commit, to the
 * channel's readers. A message that is deleted loses its pin without this event: the client
 * drops the pin on `message:deleted` itself.
 */
export const PinRemovedEvent = z.object({
  channelId: z.uuid(),
  messageId: z.uuid(),
});

export type PinRemovedEvent = z.infer<typeof PinRemovedEvent>;

/**
 * `read:updated`: this user marked a channel read (UL-230): `POST /channels/:id/read` committed.
 * Sent to `user:{id}` after the commit, so every open tab and device of the user — on any api
 * instance — clears that channel's counter without a reload. `lastReadSeq` is the stored pointer;
 * a client ignores an event whose `lastReadSeq` is not above the one it already has (events are
 * at most once and may arrive after a fresher list load). Not sent for a person's own message:
 * a send is not a read mark. The sender's own messages are excluded from their unread count even
 * when their pointer stays before a foreign unread message (UL-787).
 */
export const ReadUpdatedEvent = z.object({
  channelId: z.uuid(),
  lastReadSeq: ReadSeq,
  /**
   * The exact foreign unread count above the stored pointer (UL-787). Optional so that a client
   * keeps clearing the counter while an older api instance (no count yet) is still serving during
   * a rolling deploy; the current api always sends it.
   */
  unreadCount: z.number().int().min(0).optional(),
  /**
   * The caller's unread mentions left above the stored pointer (UL-236). Optional for the same
   * rolling-deploy reason as `unreadCount`; the current api always sends it.
   */
  mentionCount: z.number().int().min(0).optional(),
});

export type ReadUpdatedEvent = z.infer<typeof ReadUpdatedEvent>;

/**
 * `mention:new`: someone mentioned this user in a message (UL-234). The server reads the
 * `<@userId>` tokens of the body when the message is sent and writes a `mentions` row for every
 * person named there who may read the channel, except the author, in the same transaction as the
 * message. After the commit it sends this event to the `user:{id}` room of each of them who can
 * still read the channel. A person who cannot see the channel gets neither a row nor the event,
 * and the send is not refused for it.
 *
 * `<!here>` (UL-235) does the same for every other reader of the channel, with `kind: 'HERE'`;
 * someone also named with `<@userId>` gets one event, `kind: 'USER'`. An edit re-syncs the rows
 * and sends this event only to the people the new text mentions for the first time; a delete
 * removes the message's rows, so the mention counter drops without an event.
 *
 * Only a hint, at most once: the `mentions` row is the truth (the mention counter, UL-236, counts
 * rows above the read pointer). The mentioned user also gets the message itself as `message:new`;
 * this event only says that it names them, so the client can bump the channel's mention badge.
 * A mention in a thread reply (UL-841) sends no such event: a reply is outside the badge.
 */
export const MentionNewEvent = z.object({
  channelId: z.uuid(),
  messageId: z.uuid(),
  seq: MessageSeq,
  authorId: z.uuid(),
  kind: MentionKind,
});

export type MentionNewEvent = z.infer<typeof MentionNewEvent>;
/**
 * `notification:new`: a notification was committed for this user (UL-342). Sent to `user:{id}`
 * after the commit with the same full item `GET /notifications` returns, so the client patches
 * its cache without a refetch. At most once: a reconnect invalidates the notification queries.
 */
export const NotificationNewEvent = z.object({
  notification: NotificationItem,
});

export type NotificationNewEvent = z.infer<typeof NotificationNewEvent>;

/**
 * `notification:read`: one unread notification of this user was marked read, or every unread one
 * created at or before `upTo` was (UL-343). Sent to `user:{id}` after the commit, only when the
 * request changed at least one row: a repeated `PATCH` sends nothing. The single-row form carries
 * the stored `readAt`; in the read-all form `upTo` is both the cutoff and the read mark the rows
 * received, so a notification created after the click stays unread. At most once: a reconnect
 * invalidates the notification queries.
 */
export const NotificationReadEvent = z.union([
  z.object({
    id: z.uuid(),
    readAt: z.iso.datetime(),
  }),
  z.object({
    all: z.literal(true),
    upTo: z.iso.datetime(),
  }),
]);

export type NotificationReadEvent = z.infer<typeof NotificationReadEvent>;

/**
 * `task:created`: a task was created from a message (UL-285), so the message gets its plaque. Sent
 * after the commit to the live sessions of the users who may read BOTH the message's channel and
 * the tasks of the task's project (ADR-0006: recipients read at emit time, no project rooms): a
 * channel reader outside the project sees no plaque, as in the history (UL-284), and a project
 * member outside the channel learns nothing about the message. The client adds the plaque to the
 * cached feed of `channelId`. At most once: the next read of the feed carries the plaque anyway.
 * `version` is the task's version at the commit: events of one task may arrive out of order (two
 * requests on two replicas), and the client keeps the plaque of the highest version it has seen.
 */
export const TaskCreatedEvent = z.object({
  workspaceSlug: WorkspaceSlug,
  channelId: z.uuid(),
  messageId: z.uuid(),
  task: MessageTaskSchema,
  version: z.number().int().positive(),
});

export type TaskCreatedEvent = z.infer<typeof TaskCreatedEvent>;

/**
 * `task:updated`: the title, status, assignee, priority or deadline of a task changed and
 * committed (UL-285, UL-817); an edit of the description alone sends nothing. A new task sends it
 * too (UL-1022), so that open lists and boards show it. The payload carries
 * only what a plaque shows, so `task` may equal the one already shown: a client that shows more
 * (a list, a board, the card) reads the task again. Sent after the commit to the live
 * sessions of the users who may read the tasks of the project at that moment (ADR-0006), never to
 * a former member. It names no channel or message: the client updates the plaques of `task.key`
 * in the feed it has loaded for the channel it shows, in `workspaceSlug` (task keys are unique per
 * workspace only); other feeds read the current plaque when they are opened. `version` orders the
 * events of one task: the client drops one older than what it has already applied. At most once:
 * a feed read again after a lost event shows the current status.
 */
export const TaskUpdatedEvent = z.object({
  workspaceSlug: WorkspaceSlug,
  task: MessageTaskSchema,
  version: z.number().int().positive(),
});

export type TaskUpdatedEvent = z.infer<typeof TaskUpdatedEvent>;

/**
 * `task:moved`: a card was moved on the project board, to another column or inside its own
 * (UL-299). Sent after the commit to the same live sessions as `task:updated`: whoever may read the
 * tasks of the project at that moment, the mover included. A move to another column sends
 * `task:updated` too, for everything that shows the status. It carries only where the card stands
 * now: the client puts the card of `taskId` into `columnId` by `position` (keys compare byte-wise)
 * and reads the board again when it does not know the task or the column. `version` orders the
 * events of one task: the client drops one that is not newer than the card it shows, its own move
 * included. At most once: a board read again after a reconnect shows the current order.
 */
export const TaskMovedEvent = z.object({
  workspaceSlug: WorkspaceSlug,
  projectKey: ProjectKey,
  taskId: z.uuidv7(),
  taskKey: TaskKeySchema,
  columnId: z.uuidv7(),
  position: BoardPositionSchema,
  version: z.number().int().positive(),
});

export type TaskMovedEvent = z.infer<typeof TaskMovedEvent>;

/**
 * `task:pull-requests:changed`: the pull requests of these tasks changed: their state, review or
 * checks, or which of them are linked (UL-333). It says nothing about them: the client reads
 * `GET …/tasks/:taskKey/pull-requests` again. Sent after the commit to `user:{id}` of those who may
 * open the tasks and see the connected repository at that moment, so never to a support session.
 *
 * `taskKeys` is null when the connection itself changed: the repository was disconnected, or its
 * visibility or notification channel is another one. Then it goes once to each of those who could
 * see the repository before or can now. The receiver may have lost it, so the client drops what it
 * shows for every task of the project before it reads again. It is null too when the server does not
 * know any more which tasks an event touched (a retry), to those who see the repository.
 *
 * At most once: a reconnect reads the open list again.
 */
export const TaskPullRequestsChangedEvent = z.object({
  workspaceSlug: WorkspaceSlug,
  projectKey: ProjectKey,
  taskKeys: z.array(TaskKeySchema).min(1).nullable(),
});

export type TaskPullRequestsChangedEvent = z.infer<typeof TaskPullRequestsChangedEvent>;

/**
 * `board:columns:changed`: the columns of a project board changed: one was added, renamed, moved or
 * removed (UL-299). Sent after the commit to the live sessions of the project's task readers. It
 * names only the board; the client reads it again. At most once.
 */
export const BoardColumnsChangedEvent = z.object({
  workspaceSlug: WorkspaceSlug,
  projectKey: ProjectKey,
});

export type BoardColumnsChangedEvent = z.infer<typeof BoardColumnsChangedEvent>;

/**
 * `scheduled-messages:changed`: one of the user's scheduled messages changed without a request of
 * theirs in this tab (UL-201): the worker sent it or could not send it, or another tab edited it.
 * Sent to `user:{id}` after the commit. The client refetches its scheduled list (of that channel),
 * so a failed send shows its error instead of silence. At most once: the list is also read on open.
 */
export const ScheduledMessagesChangedEvent = z.object({
  channelId: z.uuid(),
});

export type ScheduledMessagesChangedEvent = z.infer<typeof ScheduledMessagesChangedEvent>;

/**
 * `project:added`: this user was added to a project in a workspace they share. Sent to `user:{id}`
 * after the commit (UL-570). The client refetches the project list of that workspace, so the
 * sidebar shows the new project without a reload. At most once: the list is also read on connect.
 * `addedAt` is when the membership began (UL-772), by the same clock as `removedAt` of
 * `project:removed`; an older server does not send it.
 */
export const ProjectAddedEvent = z.object({
  workspaceSlug: WorkspaceSlug,
  projectKey: ProjectKey,
  addedAt: z.iso.datetime().optional(),
});

export type ProjectAddedEvent = z.infer<typeof ProjectAddedEvent>;

/**
 * `project:removed`: this user's membership in a project, or in its workspace, ended (UL-571). Sent
 * to `user:{id}` after the commit. The client refetches the project list and any cached project
 * detail, so the sidebar and an open project overview follow the new state. The project may still be visible to a workspace
 * owner or admin without a project membership, so the event means the user's own membership ended,
 * not necessarily that the project disappears entirely. At most once: the list is also read on
 * connect.
 *
 * A removal from the workspace sends one per project the user could read there (UL-300), also for
 * an admin who read it by their workspace role, without a project membership.
 *
 * `removedAt` is when that project or workspace membership ended, by the database clock (UL-772).
 * The event may arrive after the `project:added` of a newer membership: one with `removedAt` earlier
 * than the last `addedAt` is about an ended membership. A client then asks the server what the user may read
 * instead of clearing the project at once. Without the field (an older server) or without a known
 * `addedAt` the order is not known: the client asks as well, and keeps an open page only on a success.
 */
export const ProjectRemovedEvent = z.object({
  workspaceSlug: WorkspaceSlug,
  projectKey: ProjectKey,
  removedAt: z.iso.datetime().optional(),
});

export type ProjectRemovedEvent = z.infer<typeof ProjectRemovedEvent>;

/**
 * `project:changed`: this user's role in a project changed (UL-572). Sent to `user:{id}` after the
 * commit. The client refetches the project card and its member list, so the admin controls follow
 * the new role without a reload. At most once and only a UI hint: every action is checked by the
 * server.
 */
export const ProjectChangedEvent = z.object({
  workspaceSlug: WorkspaceSlug,
  projectKey: ProjectKey,
});

export type ProjectChangedEvent = z.infer<typeof ProjectChangedEvent>;

/**
 * `workspace:changed`: this user's own access to a workspace changed: their role (`role`) or the
 * membership itself (`removed`). Sent to `user:{id}` of the people concerned only, after the
 * commit. It names no role and nobody else: the client reads the workspace again, together with
 * what depends on the workspace role. At most once and only a UI hint: every action is checked by
 * the server. `at` is when the change was made, by the database clock.
 *
 * Sent today for a transfer of ownership (UL-877), once to the former owner and once to the new one.
 */
export const WorkspaceChangedEvent = z.object({
  workspaceSlug: WorkspaceSlug,
  kind: z.enum(['role', 'removed']),
  at: z.iso.datetime(),
});

export type WorkspaceChangedEvent = z.infer<typeof WorkspaceChangedEvent>;

/**
 * `account:impersonation` (UL-550, ADR-0007 §7.8): support signed in as this user, read-only, or
 * that sign-in ended. Sent to the user's own sessions (`user:{id}`), never to the impersonation
 * session itself; the client shows a notice. The letter is the durable copy; this is the in-app one.
 */
export const ACCOUNT_IMPERSONATION_EVENT = 'account:impersonation';

export const AccountImpersonationEvent = z.object({
  impersonationId: z.uuid(),
  state: z.enum(['started', 'ended']),
  reason: z.string(),
  ticketRef: z.string(),
  expiresAt: z.iso.datetime(),
});

export type AccountImpersonationEvent = z.infer<typeof AccountImpersonationEvent>;

/**
 * `ai:status`: an AI request of this user changed state (UL-383, STACK §7.4): it moved in the
 * queue, started, finished, failed or was cancelled. Sent by the worker (through the relay) to the
 * author's `user:{id}` room only, after the state is stored. The fields mean what they mean in
 * `AiRequest` (ai.ts). On `DONE` the client reads `GET /ai/requests/:requestId` for the result: the
 * event carries no answer, because citations are checked against the reader's access on read.
 *
 * At most once and possibly out of order across replicas: a client never moves a request back from
 * a terminal status, and after every `connect` it reads the requests it still shows as running.
 */
export const AI_STATUS_EVENT = 'ai:status';

export const AiStatusEvent = z.object({
  requestId: z.uuid(),
  status: AiStatus,
  position: AiQueuePosition.nullable(),
  etaMs: AiEtaMs.optional(),
  error: AiRequestError.nullable(),
});

export type AiStatusEvent = z.infer<typeof AiStatusEvent>;

/**
 * `ai:delta`: the next piece of the answer text while a request is `RUNNING`, for the author's
 * `user:{id}` room only. `index` counts the pieces of one request from 0; the client appends
 * them in `index` order, drops a repeated one, and on a gap waits for `DONE` and reads the whole
 * result instead. The stored result is the truth: deltas are a preview and are never stored.
 */
export const AI_DELTA_EVENT = 'ai:delta';

export const AiDeltaEvent = z.object({
  requestId: z.uuid(),
  index: z.int().nonnegative(),
  text: z.string(),
});

export type AiDeltaEvent = z.infer<typeof AiDeltaEvent>;

/**
 * `standup:summary`: the AI summary of a standup day changed state (UL-407). Sent after the state is
 * stored to the people who read the day's thread right now, never to a support session. It carries no
 * text: the client reads `GET …/standup/runs/:localDate/summary`, which checks access and the sources.
 * An edited or deleted answer removes the summary without this event: read it again on
 * `thread:reply:updated` and `thread:reply:deleted` of the day's thread.
 */
export const STANDUP_SUMMARY_EVENT = 'standup:summary';

export const StandupSummaryEvent = z.object({
  projectId: z.uuid(),
  localDate: StandupLocalDate,
  status: StandupSummaryStatus,
});

export type StandupSummaryEvent = z.infer<typeof StandupSummaryEvent>;

/**
 * Server → client events, used as `Server<ClientToServerEvents, ServerToClientEvents>` in the api
 * and `Socket<ServerToClientEvents, ClientToServerEvents>` in the web client.
 */
export interface ServerToClientEvents {
  [MESSAGE_NEW_EVENT]: (event: MessageNewEvent) => void;
  [MESSAGE_UPDATED_EVENT]: (event: MessageUpdatedEvent) => void;
  [MESSAGE_DELETED_EVENT]: (event: MessageDeletedEvent) => void;
  [CHANNEL_REMOVED_EVENT]: (event: ChannelRemovedEvent) => void;
  [DIRECT_MESSAGES_CHANGED_EVENT]: (event: DirectMessagesChangedEvent) => void;
  [CHANNEL_CHANGED_EVENT]: (event: ChannelChangedEvent) => void;
  [CHANNEL_UPDATED_EVENT]: (event: ChannelUpdatedEvent) => void;
  [REACTION_CHANGED_EVENT]: (event: ReactionChangedEvent) => void;
  [TYPING_EVENT]: (event: TypingEvent) => void;
  [FILE_READY_EVENT]: (event: FileReadyEvent) => void;
  [PRESENCE_CHANGED_EVENT]: (event: PresenceChangedEvent) => void;
  [THREAD_REPLY_NEW_EVENT]: (event: ThreadReplyNewEvent) => void;
  [THREAD_REPLY_UPDATED_EVENT]: (event: ThreadReplyChangedEvent) => void;
  [THREAD_REPLY_DELETED_EVENT]: (event: ThreadReplyChangedEvent) => void;
  [PIN_ADDED_EVENT]: (event: PinAddedEvent) => void;
  [PIN_REMOVED_EVENT]: (event: PinRemovedEvent) => void;
  [READ_UPDATED_EVENT]: (event: ReadUpdatedEvent) => void;
  [MENTION_NEW_EVENT]: (event: MentionNewEvent) => void;
  [TASK_CREATED_EVENT]: (event: TaskCreatedEvent) => void;
  [TASK_UPDATED_EVENT]: (event: TaskUpdatedEvent) => void;
  [TASK_MOVED_EVENT]: (event: TaskMovedEvent) => void;
  [TASK_PULL_REQUESTS_CHANGED_EVENT]: (event: TaskPullRequestsChangedEvent) => void;
  [BOARD_COLUMNS_CHANGED_EVENT]: (event: BoardColumnsChangedEvent) => void;
  [SCHEDULED_MESSAGES_CHANGED_EVENT]: (event: ScheduledMessagesChangedEvent) => void;
  [PROJECT_ADDED_EVENT]: (event: ProjectAddedEvent) => void;
  [PROJECT_REMOVED_EVENT]: (event: ProjectRemovedEvent) => void;
  [PROJECT_CHANGED_EVENT]: (event: ProjectChangedEvent) => void;
  [WORKSPACE_CHANGED_EVENT]: (event: WorkspaceChangedEvent) => void;
  [ACCOUNT_IMPERSONATION_EVENT]: (event: AccountImpersonationEvent) => void;
  [AI_STATUS_EVENT]: (event: AiStatusEvent) => void;
  [AI_DELTA_EVENT]: (event: AiDeltaEvent) => void;
  [STANDUP_SUMMARY_EVENT]: (event: StandupSummaryEvent) => void;
  [NOTIFICATION_NEW_EVENT]: (event: NotificationNewEvent) => void;
  [NOTIFICATION_READ_EVENT]: (event: NotificationReadEvent) => void;
}

/**
 * The payload schema of every server → client event (UL-259). A process that has no sockets (the
 * worker) sends events to the api replicas over Redis; each replica parses the payload with the
 * schema of its event before emitting, so only an event named here, in its contract shape, ever
 * reaches a socket. A new event goes into {@link ServerToClientEvents} and here; the `satisfies`
 * fails the build if one is missing or its schema does not match.
 */
export const SERVER_TO_CLIENT_EVENT_SCHEMAS = {
  [MESSAGE_NEW_EVENT]: MessageNewEvent,
  [MESSAGE_UPDATED_EVENT]: MessageUpdatedEvent,
  [MESSAGE_DELETED_EVENT]: MessageDeletedEvent,
  [CHANNEL_REMOVED_EVENT]: ChannelRemovedEvent,
  [DIRECT_MESSAGES_CHANGED_EVENT]: DirectMessagesChangedEvent,
  [CHANNEL_CHANGED_EVENT]: ChannelChangedEvent,
  [CHANNEL_UPDATED_EVENT]: ChannelUpdatedEvent,
  [FILE_READY_EVENT]: FileReadyEvent,
  [THREAD_REPLY_NEW_EVENT]: ThreadReplyNewEvent,
  [THREAD_REPLY_UPDATED_EVENT]: ThreadReplyChangedEvent,
  [THREAD_REPLY_DELETED_EVENT]: ThreadReplyChangedEvent,
  [PIN_ADDED_EVENT]: PinAddedEvent,
  [PIN_REMOVED_EVENT]: PinRemovedEvent,
  [READ_UPDATED_EVENT]: ReadUpdatedEvent,
  [MENTION_NEW_EVENT]: MentionNewEvent,
  [TASK_CREATED_EVENT]: TaskCreatedEvent,
  [TASK_UPDATED_EVENT]: TaskUpdatedEvent,
  [TASK_MOVED_EVENT]: TaskMovedEvent,
  [TASK_PULL_REQUESTS_CHANGED_EVENT]: TaskPullRequestsChangedEvent,
  [BOARD_COLUMNS_CHANGED_EVENT]: BoardColumnsChangedEvent,
  [REACTION_CHANGED_EVENT]: ReactionChangedEvent,
  [TYPING_EVENT]: TypingEvent,
  [ACCOUNT_IMPERSONATION_EVENT]: AccountImpersonationEvent,
  [PRESENCE_CHANGED_EVENT]: PresenceChangedEvent,
  [SCHEDULED_MESSAGES_CHANGED_EVENT]: ScheduledMessagesChangedEvent,
  [PROJECT_ADDED_EVENT]: ProjectAddedEvent,
  [PROJECT_REMOVED_EVENT]: ProjectRemovedEvent,
  [PROJECT_CHANGED_EVENT]: ProjectChangedEvent,
  [WORKSPACE_CHANGED_EVENT]: WorkspaceChangedEvent,
  [AI_STATUS_EVENT]: AiStatusEvent,
  [AI_DELTA_EVENT]: AiDeltaEvent,
  [STANDUP_SUMMARY_EVENT]: StandupSummaryEvent,
  [NOTIFICATION_NEW_EVENT]: NotificationNewEvent,
  [NOTIFICATION_READ_EVENT]: NotificationReadEvent,
} as const satisfies {
  [E in keyof ServerToClientEvents]: z.ZodType<Parameters<ServerToClientEvents[E]>[0]>;
};

/**
 * Client → server events: transient signals only, never data that is stored (that goes over
 * REST). The payload is `unknown` on the server, which validates it with the schema.
 */
export interface ClientToServerEvents {
  [TYPING_EVENT]: (request: TypingRequest) => void;
}
