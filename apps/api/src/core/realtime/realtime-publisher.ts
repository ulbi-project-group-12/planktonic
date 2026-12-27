import type { ServerToClientEvents } from '@app/contracts';
import type { PeopleScope } from './relay-message.js';

/**
 * How services push realtime events (STACK §3.1, §4.2). A service depends on this token and never
 * on the gateway: the api binds it to the Socket.IO server, a future worker to a Redis relay.
 *
 * Delivery is at most once. Callers publish only after their transaction commits, and a lost
 * event is healed by the client (a `seq` gap or the reconnect catch-up, STACK §4.3/§4.4), so
 * neither method throws into the request that triggered it.
 */
export abstract class RealtimePublisher {
  /** Emits to a room the caller names: a `user:{id}` room for personal events. */
  abstract publish<E extends keyof ServerToClientEvents>(
    room: string,
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): void;

  /**
   * Emits once to the `user:{id}` rooms of these users: a socket of several of them gets one copy.
   * For events whose audience is read at emit time by the caller (presence, UL-237).
   */
  abstract publishToUsers<E extends keyof ServerToClientEvents>(
    userIds: readonly string[],
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): void;

  /**
   * Emits a channel event to the live sessions of the users who may read the channel at this
   * moment (ADR-0006 and its amendment): reads them once, by the same ACL rule as every channel
   * read, and emits to their `session:{id}` rooms. Call it after the commit; the caller waits for
   * that one query, not for the emit. The only way to send a channel's content to sockets: there
   * are no channel rooms whose membership could be stale.
   */
  abstract publishToChannel<E extends keyof ServerToClientEvents>(
    channelId: string,
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): Promise<void>;

  /**
   * `publishToChannel` without the support sessions (UL-330), for what they must not see even in a
   * PUBLIC channel: the data of a connected repository (ADR-0011 §2). With `projectRepoId` it also
   * goes to nobody once the channel is not that repository's notification channel any more, so the
   * recipients are readers of the channel who pass `AccessService.canSeeRepo`.
   */
  abstract publishToPeople<E extends keyof ServerToClientEvents>(
    scope: PeopleScope,
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): Promise<void>;

  /**
   * Emits a task event (UL-285) to the live sessions of the users who may read the tasks of
   * `projectId` — and, when `channelId` is given, also read that channel: an event about a message
   * reaches only those who see both the message and the task. Same rules as `publishToChannel`:
   * recipients read once after the caller's commit (ADR-0006, no project rooms), never throws.
   */
  abstract publishToTaskReaders<E extends keyof ServerToClientEvents>(
    scope: { projectId: string; channelId?: string },
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): Promise<void>;
}
