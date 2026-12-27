import type { ServerToClientEvents } from '@app/contracts';
import type { PeopleScope, TaskReadersScope } from './relay-message.js';

/**
 * Emits to the sockets of this api replica only (UL-259): the receiving end of the worker's relay.
 * Every replica receives each `rt:relay` message and emits it to its own sockets, so a client gets
 * the event once whichever replica it is connected to; going through the cluster adapter instead
 * would deliver it once per replica.
 *
 * The api binds it to the Socket.IO server (RealtimeService); the token keeps core/realtime free
 * of the gateway module.
 */
export abstract class LocalRealtimeEmitter {
  /** `payload` has been parsed with the schema of `event` (relay-message.ts). */
  abstract emitLocal(room: string, event: keyof ServerToClientEvents, payload: unknown): void;

  /** Ends this session's sockets on this replica after a relayed revocation. */
  abstract disconnectLocalSession(sessionId: string): void;

  /** Reads the channel's reader sessions (ADR-0006) and emits to those on this replica. */
  abstract emitLocalToChannel(
    channelId: string,
    event: keyof ServerToClientEvents,
    payload: unknown,
  ): Promise<void>;

  /** Reads the sessions of the scope's people (UL-330) and emits to those on this replica. */
  abstract emitLocalToPeople(
    scope: PeopleScope,
    event: keyof ServerToClientEvents,
    payload: unknown,
  ): Promise<void>;

  /** Reads the task readers of the scope (UL-285) and emits to those on this replica. */
  abstract emitLocalToTaskReaders(
    scope: TaskReadersScope,
    event: keyof ServerToClientEvents,
    payload: unknown,
  ): Promise<void>;
}
