import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { PRESENCE_CHANGED_EVENT, type PresenceStatus } from '@app/contracts';
import { reportSocketError } from '../../errors/report-error.js';
import { RealtimePublisher } from '../realtime-publisher.js';
import { PresenceConnection } from './presence.connection.js';
import { PresenceRepository } from './presence.repository.js';
import {
  PRESENCE_HEARTBEAT_MS,
  PRESENCE_SETTLE_MARGIN_MS,
  PRESENCE_TIMINGS,
} from './presence.timings.js';

/** A socket as presence sees it: its id, its user, and whether it is still open. */
export interface PresenceSocket {
  readonly id: string;
  readonly connected: boolean;
  readonly data: { userId?: string };
}

/**
 * Presence of users across replicas (STACK §4.5, UL-237). The gateway reports every admitted
 * socket that opens and closes; this service keeps the user's entries in Redis (PresenceStore),
 * refreshes the entries of this replica's live sockets every {@link PRESENCE_HEARTBEAT_MS}, and
 * announces `presence:changed` when the user's first socket opens or when the grace period after
 * the last one closing passes with no socket back.
 *
 * The grace timer runs on the replica where the last socket closed, but the decision is made in
 * Redis when it fires: a socket that opened meanwhile on any replica cancels the offline, and a
 * later close moves the deadline to that close's own timer. A replica that dies with its timers
 * leaves the offline to the sweeper of UL-238.
 *
 * Best effort, like every realtime event: a Redis or database failure is logged and the socket
 * goes on; the client reloads the snapshot on every connect.
 */
@Injectable()
export class PresenceService implements OnApplicationShutdown {
  private readonly logger = new Logger(PresenceService.name);
  private readonly graceTimers = new Map<string, NodeJS.Timeout>();
  private heartbeat?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly connection: PresenceConnection,
    private readonly repository: PresenceRepository,
    private readonly publisher: RealtimePublisher,
  ) {}

  /**
   * Starts the heartbeat over this replica's sockets (the gateway passes the namespace's local
   * socket map). Calling it again replaces the source.
   */
  startHeartbeat(sockets: () => Iterable<PresenceSocket>): void {
    clearInterval(this.heartbeat);
    this.heartbeat = setInterval(() => {
      void this.beat(sockets());
    }, PRESENCE_HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  /** An admitted socket opened: the user is online, announced if it is their first socket. */
  async connected(socket: PresenceSocket): Promise<void> {
    const userId = socket.data.userId;
    if (!userId) return;
    try {
      if (await this.connection.run((store) => store.touch(userId, socket.id))) {
        await this.announce(userId, 'online');
      }
    } catch (error) {
      this.fail(`record socket ${socket.id} of user ${userId}`, error);
    }
  }

  /** A socket closed: when it was the user's last, the offline waits for the grace period. */
  async disconnected(socket: PresenceSocket): Promise<void> {
    const userId = socket.data.userId;
    if (!userId) return;
    try {
      const deadline = await this.connection.run((store) => store.release(userId, socket.id));
      if (deadline !== null) this.scheduleSettle(userId);
    } catch (error) {
      this.fail(`release socket ${socket.id} of user ${userId}`, error);
    }
  }

  /** The users among `userIds` who are online now (snapshot). Rejects when Redis fails. */
  online(userIds: readonly string[]): Promise<string[]> {
    return this.connection.run((store) => store.online(userIds));
  }

  onApplicationShutdown(): void {
    this.stopped = true;
    clearInterval(this.heartbeat);
    for (const timer of this.graceTimers.values()) clearTimeout(timer);
    this.graceTimers.clear();
  }

  private scheduleSettle(userId: string): void {
    if (this.stopped) return;
    // One pending check per user on this replica: a later close here owns the later deadline.
    clearTimeout(this.graceTimers.get(userId));
    const timer = setTimeout(() => {
      this.graceTimers.delete(userId);
      void this.settle(userId);
    }, PRESENCE_TIMINGS.graceMs + PRESENCE_SETTLE_MARGIN_MS);
    timer.unref();
    this.graceTimers.set(userId, timer);
  }

  private async settle(userId: string): Promise<void> {
    try {
      if (await this.connection.run((store) => store.settle(userId))) {
        await this.announce(userId, 'offline');
      }
    } catch (error) {
      this.fail(`settle the presence of user ${userId}`, error);
    }
  }

  private async beat(sockets: Iterable<PresenceSocket>): Promise<void> {
    const live = [...sockets].filter((socket) => socket.connected && socket.data.userId);
    // Each refresh is queued on the connection in the same tick as the `connected` check, so a
    // close that comes later is applied after it and cannot be undone by it.
    await Promise.all(live.map((socket) => this.connected(socket)));
  }

  private async announce(userId: string, status: PresenceStatus): Promise<void> {
    const audience = await this.repository.listAudience(userId);
    if (!audience.includes(userId)) audience.push(userId);
    this.publisher.publishToUsers(audience, PRESENCE_CHANGED_EVENT, { userId, status });
  }

  private fail(what: string, error: unknown): void {
    this.logger.error(`Failed to ${what}`, error instanceof Error ? error.stack : String(error));
    reportSocketError(error, 'presence');
  }
}
