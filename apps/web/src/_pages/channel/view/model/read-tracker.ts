/** How long a message must stay on screen in an active tab to count as read; also the shortest
 * gap between two marks of one channel. */
export const MARK_READ_DELAY_MS = 1_000;

/** The pause before a failed mark is sent again: doubled by each failure, up to the longest one. */
export const MARK_RETRY_MS = 2_000;
export const LONGEST_MARK_RETRY_MS = 30_000;

export interface ReadTracker {
  /** A message row entered (`onScreen`) or left the viewport of the feed. */
  update(row: object, seq: string, onScreen: boolean): void;
  /** A loaded message is the reader's own, whether or not its row is mounted or visible. */
  noteOwn(seq: string): void;
  /** The tab became visible and focused (`true`), or hidden or blurred (`false`). */
  setActive(active: boolean): void;
  /** The connection is back: a mark that failed goes out now. */
  reconnected(): void;
  /**
   * The stored read pointer moved forward (a mark reply, or `read:updated` from another tab).
   * Never backwards: the tracker keeps the furthest contiguous position it knows.
   */
  setReadThrough(seq: string): void;
  /**
   * Sends what was read and not sent yet now (leaving the channel) and stops the tracker. When that
   * mark, or the one still under way, fails, `onLeftUnsent` gets it (UL-808).
   */
  dispose(): void;
}

interface Row {
  seq: bigint;
  /** Running while the row is on screen in an active tab and has not been read yet. */
  dwell?: ReturnType<typeof setTimeout>;
  /** When the running dwell ends (`Date.now()` time). */
  readAt: number;
  read: boolean;
}

/**
 * When a message counts as read (UL-231, architecture §4.5: delivered is not read): it has been
 * on screen in the feed for `MARK_READ_DELAY_MS` without a break while the tab was visible and its
 * window had focus. A tab that is visible but not focused (a second monitor) does not read: the
 * person may be looking elsewhere, and a message left unread there is cheaper than one wrongly
 * marked read. Leaving the screen, hiding the tab or blurring the window restarts the count.
 *
 * UL-788 adds the contiguous rule: the mark starts at the first unread position and moves only
 * while every foreign position in between has been read. `seq` is gapless, so an unknown position
 * is a foreign message until the feed proves otherwise — it blocks the stretch. The reader's own
 * messages never block: the loaded message data proves authorship (`noteOwn`), whether or not the
 * virtual list ever mounts the row. Rows read ahead after a jump stay in `seenForeign` for this visit:
 * they are not sent early, and count immediately once the contiguous stretch reaches them.
 *
 * The furthest contiguously read seq goes out at once, then at most once per
 * `MARK_READ_DELAY_MS`; never a seq at or below one already sent. A failed mark is sent again after a
 * growing pause (UL-803), and at once on the next return to the tab or a reconnect; what is read
 * meanwhile goes with it. A mark the server refused for good (`canRetry`) waits for one of those two
 * or for a further position, and that one waits for the same growing pause (UL-796).
 */
export function createReadTracker(
  send: (seq: string) => Promise<unknown>,
  {
    active: initiallyActive,
    readThroughSeq,
    onReadThrough,
    onLeftUnsent,
    canRetry = () => true,
    delayMs = MARK_READ_DELAY_MS,
  }: {
    active: boolean;
    readThroughSeq: string;
    /**
     * The contiguous stretch grew: at once, before the server has answered the mark. When the mark
     * fails, the stretch is back where the server has it.
     */
    onReadThrough?: (seq: string) => void;
    /** The last mark failed after `dispose`: the tracker does not repeat it any more. */
    onLeftUnsent?: (seq: string, error: unknown) => void;
    /** Whether the same mark can succeed later, after it failed with `error`. */
    canRetry?: (error: unknown) => boolean;
    delayMs?: number;
  },
): ReadTracker {
  const rows = new Map<object, Row>();
  /** Foreign rows whose full second is done, including ones beyond a gap. */
  const seenForeign = new Set<bigint>();
  /** Positions the feed has proven to be the reader's own messages. */
  const knownOwn = new Set<bigint>();
  let active = initiallyActive;
  let readThrough = BigInt(readThroughSeq);
  /** The newest value the server is known to have accepted (or already had). */
  let confirmed = readThrough;
  /** The newest value a request was started for; a failure rolls it back to `confirmed`. */
  let attempted = readThrough;
  let cooldown: ReturnType<typeof setTimeout> | undefined;
  /** Running while a failed mark waits for its next attempt; nothing else is sent meanwhile. */
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  /** The position of the last mark counted in `failures`. */
  let failed = readThrough;
  /** The position of a mark that cannot succeed. */
  let refused: bigint | undefined;
  let disposed = false;
  /** The last position given to `onReadThrough`. */
  let reported = readThrough;

  const report = (value: bigint) => {
    reported = value;
    onReadThrough?.(value.toString());
  };

  const sendSeen = () => {
    const value = readThrough;
    attempted = value;
    send(value.toString()).then(
      () => {
        if (value > confirmed) confirmed = value;
        // A late answer to an older mark does not say that the failed one gets through now.
        if (value >= failed) failures = 0;
        // A retry that worked: the failure before it had taken the position back.
        if (!disposed && confirmed > reported) report(confirmed);
      },
      (error: unknown) => {
        if (attempted !== value) return;
        attempted = confirmed;
        if (disposed) {
          onLeftUnsent?.(value.toString(), error);
          return;
        }
        report(confirmed);
        failed = value;
        if (!canRetry(error)) refused = value;
        retryLater();
      },
    );
  };

  const retryLater = () => {
    const pause = Math.min(LONGEST_MARK_RETRY_MS, MARK_RETRY_MS * 2 ** failures);
    failures += 1;
    clearTimeout(retry);
    retry = setTimeout(() => {
      retry = undefined;
      flush();
    }, pause);
  };

  const retryNow = () => {
    clearTimeout(retry);
    retry = undefined;
    refused = undefined;
    flush();
  };

  const flush = () => {
    if (readThrough <= attempted || cooldown !== undefined || retry !== undefined) return;
    if (refused !== undefined && readThrough <= refused) return;
    sendSeen();
    cooldown = setTimeout(() => {
      cooldown = undefined;
      flush();
    }, delayMs);
  };

  /** Moves the contiguous frontier over positions proven foreign-read or own. */
  const advance = () => {
    let moved = false;
    for (;;) {
      const next = readThrough + 1n;
      const foreignRead = seenForeign.delete(next);
      const own = knownOwn.delete(next);
      if (!foreignRead && !own) break;
      readThrough = next;
      moved = true;
    }
    if (moved) report(readThrough);
    flush();
  };

  const stopDwell = (row: Row) => {
    if (row.dwell === undefined) return;
    clearTimeout(row.dwell);
    row.dwell = undefined;
  };

  const finishDwell = (row: Row) => {
    row.dwell = undefined;
    row.read = true;
    seenForeign.add(row.seq);
  };

  const startDwell = (row: Row) => {
    if (row.read || row.dwell !== undefined || row.seq <= readThrough) return;
    row.readAt = Date.now() + delayMs;
    row.dwell = setTimeout(() => {
      // Rows whose second is up as well are read with this one, so they go out in one mark.
      const now = Date.now();
      for (const other of rows.values()) {
        if (other.dwell !== undefined && other !== row && other.readAt <= now) {
          stopDwell(other);
          finishDwell(other);
        }
      }
      finishDwell(row);
      advance();
    }, delayMs);
  };

  return {
    update(element, seq, onScreen) {
      const current = rows.get(element);
      if (!onScreen) {
        if (current) stopDwell(current);
        rows.delete(element);
        return;
      }
      const value = BigInt(seq);
      if (current || value <= readThrough) return;
      const row: Row = { seq: value, readAt: 0, read: false };
      rows.set(element, row);
      if (active) startDwell(row);
    },
    noteOwn(seq) {
      const value = BigInt(seq);
      if (value <= readThrough) return;
      knownOwn.add(value);
      advance();
    },
    setActive(next) {
      active = next;
      for (const row of rows.values()) {
        if (next) startDwell(row);
        else stopDwell(row);
      }
      if (next) retryNow();
    },
    reconnected() {
      failures = 0;
      retryNow();
    },
    setReadThrough(seq) {
      const next = BigInt(seq);
      // Also behind the local position: a mark that fails goes back to what the server has.
      if (next > confirmed) confirmed = next;
      // A failed mark that another tab has made meanwhile is not sent again.
      if (next > attempted) attempted = next;
      if (next <= readThrough) {
        if (next > reported) report(next);
        return;
      }
      readThrough = next;
      for (const value of seenForeign) if (value <= next) seenForeign.delete(value);
      for (const value of knownOwn) if (value <= next) knownOwn.delete(value);
      // Rows read ahead in this visit count as soon as the stored stretch reaches them; an
      // explicit mark from another device is one way the stretch can move without a row event here.
      advance();
    },
    dispose() {
      disposed = true;
      for (const row of rows.values()) stopDwell(row);
      rows.clear();
      if (cooldown !== undefined) clearTimeout(cooldown);
      cooldown = undefined;
      clearTimeout(retry);
      if (readThrough > attempted) sendSeen();
    },
  };
}
