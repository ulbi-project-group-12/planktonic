/** How long a message must stay on screen in an active tab to count as read; also the shortest
 * gap between two marks of one channel. */
export const MARK_READ_DELAY_MS = 1_000;

export interface ReadTracker {
  /** A message row entered (`onScreen`) or left the viewport of the feed. */
  update(row: object, seq: string, onScreen: boolean, own?: boolean): void;
  /** A loaded message is the reader's own, whether or not its row is mounted or visible. */
  noteOwn(seq: string): void;
  /** The tab became visible and focused (`true`), or hidden or blurred (`false`). */
  setActive(active: boolean): void;
  /**
   * The stored read pointer moved forward (a mark reply, or `read:updated` from another tab).
   * Never backwards: the tracker keeps the furthest contiguous position it knows.
   */
  setReadThrough(seq: string): void;
  /** Sends what was read and not sent yet now (leaving the channel) and stops the tracker. */
  dispose(): void;
}

interface Row {
  seq: bigint;
  own: boolean;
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
 * rows never count and never block; loaded message data proves authorship even when the virtual
 * list never mounts the row. Rows read ahead after a jump stay in `seenForeign` for this visit:
 * they are not sent early, and count immediately once the contiguous stretch reaches them.
 *
 * The furthest contiguously read seq goes out at once, then at most once per
 * `MARK_READ_DELAY_MS`; never a seq at or below one already sent. A failed mark is retried by the
 * next read or the next return to the tab.
 */
export function createReadTracker(
  send: (seq: string) => Promise<unknown>,
  {
    active: initiallyActive,
    readThroughSeq,
    delayMs = MARK_READ_DELAY_MS,
  }: { active: boolean; readThroughSeq: string; delayMs?: number },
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

  const sendSeen = () => {
    const value = readThrough;
    attempted = value;
    send(value.toString()).then(
      () => {
        if (value > confirmed) confirmed = value;
      },
      () => {
        if (attempted === value) attempted = confirmed;
      },
    );
  };

  const flush = () => {
    if (readThrough <= attempted || cooldown !== undefined) return;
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
    if (moved) flush();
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
    if (row.read || row.dwell !== undefined || row.own || row.seq <= readThrough) return;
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
    update(element, seq, onScreen, own = false) {
      const value = BigInt(seq);
      const current = rows.get(element);
      if (!onScreen) {
        if (current) stopDwell(current);
        rows.delete(element);
        // Authorship is a fact of the loaded row, not something the reader must look at for a
        // second: own messages never block the contiguous stretch. The virtual list also mounts
        // overscan rows outside the viewport; without recording them here a small own row the
        // viewport skipped over would stay an unknown foreign position forever.
        if (own && value > readThrough) {
          knownOwn.add(value);
          advance();
        }
        return;
      }
      if (current) {
        // The author id can arrive after the row did: an own row stops being a possible foreign
        // one, while the opposite direction is only a stale-row oddity and is corrected too.
        if (current.own !== own) {
          stopDwell(current);
          rows.delete(element);
        } else {
          return;
        }
      }
      if (own) {
        if (value > readThrough) {
          knownOwn.add(value);
          advance();
        }
        return;
      }
      if (value <= readThrough) return;
      const row: Row = { seq: value, own, readAt: 0, read: false };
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
      if (next) flush();
    },
    setReadThrough(seq) {
      const next = BigInt(seq);
      if (next <= readThrough) return;
      readThrough = next;
      if (next > confirmed) confirmed = next;
      if (next > attempted) attempted = next;
      for (const value of seenForeign) if (value <= next) seenForeign.delete(value);
      for (const value of knownOwn) if (value <= next) knownOwn.delete(value);
      // Rows read ahead in this visit count as soon as the stored stretch reaches them; an
      // explicit mark from another device is one way the stretch can move without a row event here.
      advance();
    },
    dispose() {
      for (const row of rows.values()) stopDwell(row);
      rows.clear();
      if (cooldown !== undefined) clearTimeout(cooldown);
      cooldown = undefined;
      if (readThrough > attempted) sendSeen();
    },
  };
}
