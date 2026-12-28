import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Counter } from 'prom-client';
import type { RedisClientType } from 'redis';
import { MetricsService } from '../metrics/metrics.service.js';
import { STREAM_NAME, STREAM_READ_COUNT } from './redis-streams.adapter.js';

/** The shortest time between two drops; it doubles with every drop while the laps go on. */
export const LAP_DROP_PAUSE_MS = 30_000;
/** The longest pause, and how long without a lap makes the next pause the shortest one again. */
export const LAP_DROP_MAX_PAUSE_MS = 5 * 60_000;

/** The stream reads of a connection, `xRead` replaceable. */
export type StreamReader = {
  -readonly [Command in 'xRead' | 'xRevRange']: RedisClientType[Command];
};

/** What XREAD answers, as far as the watch looks; the client's own type is `any`. */
type StreamReply = { messages: { id: string }[] }[] | null;

/** Notes the sockets open now and returns what closes them (later, if the pause still runs). */
export type PrepareDrop = () => () => void;

/**
 * Notices that this replica fell further behind the Socket.IO stream than the stream keeps
 * (UL-906, ADR-0006). Redis answers an XREAD from a trimmed id with the oldest entries it still
 * has, without an error, and the adapter goes on from there: its sockets never get the entries in
 * between, and nothing tells them. So the replica closes its own sockets, and the clients read
 * what they missed over REST, as after any reconnect.
 *
 * The check: the id the read started from, or an older one, is still in the stream, or entries
 * after it may be gone. A lapped reader is at least `STREAM_MAX_LEN` entries behind, so its next
 * batch is always full; only full batches are checked, which costs nothing in normal work.
 *
 * It errs towards a drop: an offset trimmed right after its read, or the first full batch after
 * Redis lost its data, counts as a lap too. The pause between drops bounds that, and a replica
 * that is lapped again and again. A lap during the pause is not forgotten: the sockets open at
 * that moment are closed when it ends. One connected later has read REST after the lost entries.
 */
@Injectable()
export class StreamLapWatch implements OnApplicationShutdown {
  private readonly logger = new Logger(StreamLapWatch.name);
  private readonly laps: Counter;
  private prepareDrop?: PrepareDrop;
  /** The drop that waits for the pause to end. */
  private pending?: () => void;
  private timer?: NodeJS.Timeout;
  private pauseMs = LAP_DROP_PAUSE_MS;
  private lastLapAt = -Infinity;
  private lastDropAt = -Infinity;
  private nextDropAt = -Infinity;
  private closed = false;

  constructor(metrics: MetricsService) {
    this.laps = new Counter({
      name: 'realtime_stream_lapped_total',
      help: 'Reads of the Socket.IO stream that found their offset already trimmed',
      registers: [metrics.registry],
    });
  }

  /** Set by the adapter once the Socket.IO server exists. */
  onLapped(prepareDrop: PrepareDrop): void {
    this.prepareDrop = prepareDrop;
  }

  /** Watches the XREADs of `client`. The reply goes back untouched and does not wait for a check. */
  watch(client: StreamReader): void {
    const read = client.xRead.bind(client);
    client.xRead = (async (...args: Parameters<typeof read>) => {
      const reply = (await read(...args)) as StreamReply;
      const [streams] = args;
      const from = (Array.isArray(streams) ? streams : [streams]).find(
        ({ key }) => key === STREAM_NAME,
      );
      const count = reply?.[0]?.messages.length ?? 0;
      // `$` is not an entry: a reader that has read nothing yet has no offset to lose.
      if (from && from.id !== '$' && count >= STREAM_READ_COUNT) {
        void this.check(client, String(from.id));
      }
      return reply;
    }) as unknown as StreamReader['xRead'];
  }

  onApplicationShutdown(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.pending = undefined;
  }

  /**
   * On the reader's own connection, which has just answered: the command is sent before the
   * adapter's next (blocking) XREAD, so it runs right after the read it judges. Never rejects.
   */
  private async check(client: StreamReader, offset: string): Promise<void> {
    try {
      const kept = await client.xRevRange(STREAM_NAME, offset, '-', { COUNT: 1 });
      if (!kept || kept.length === 0) this.lapped(offset);
    } catch (error) {
      // The connection broke in between. An outage drops events for everybody anyway, and the
      // clients heal as after one (ADR-0006): no reason to close every socket on a guess.
      this.logger.warn(
        `Could not check the stream offset ${offset}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private lapped(offset: string): void {
    // The answer of a check may come after the shutdown.
    if (this.closed) return;
    this.laps.inc();
    const now = performance.now();
    if (now - this.lastLapAt >= LAP_DROP_MAX_PAUSE_MS) {
      // The pause that already runs is cut short too, or it would hold this drop for minutes.
      this.pauseMs = LAP_DROP_PAUSE_MS;
      this.nextDropAt = Math.min(this.nextDropAt, this.lastDropAt + LAP_DROP_PAUSE_MS);
    }
    this.lastLapAt = now;

    const alreadyWaiting = this.pending !== undefined;
    this.pending = this.prepareDrop?.();
    if (alreadyWaiting) return;
    const waitMs = Math.max(0, this.nextDropAt - now);
    this.logger.warn(
      `This replica fell behind the Socket.IO stream (offset ${offset} is trimmed): closing its sockets in ${String(Math.round(waitMs))} ms so that the clients catch up`,
    );
    if (waitMs === 0) {
      this.drop();
      return;
    }
    this.timer = setTimeout(() => {
      this.drop();
    }, waitMs);
    this.timer.unref();
  }

  private drop(): void {
    const drop = this.pending;
    this.pending = undefined;
    this.lastDropAt = performance.now();
    this.nextDropAt = this.lastDropAt + this.pauseMs;
    this.pauseMs = Math.min(this.pauseMs * 2, LAP_DROP_MAX_PAUSE_MS);
    drop?.();
  }
}
