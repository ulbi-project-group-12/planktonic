/** How long a message must stay on screen in an active tab to count as read; also the shortest
 * gap between two marks of one channel. */
export const MARK_READ_DELAY_MS = 1_000;

export interface ReadTracker {
  /** A message row entered (`onScreen`) or left the viewport of the feed. */
  update(row: object, seq: string, onScreen: boolean): void;
  /** The tab became visible and focused (`true`), or hidden or blurred (`false`). */
  setActive(active: boolean): void;
  /** Sends what was read and not sent yet now (leaving the channel) and stops the tracker. */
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
 * The highest seq read goes out at once, then at most once per `MARK_READ_DELAY_MS`; never a seq
 * at or below one already sent. A failed mark is forgotten, so the next read or the next return to
 * the tab sends it again.
 */
export function createReadTracker(
  send: (seq: string) => Promise<unknown>,
  { active: initiallyActive, delayMs = MARK_READ_DELAY_MS }: { active: boolean; delayMs?: number },
): ReadTracker {
  const rows = new Map<object, Row>();
  let active = initiallyActive;
  let seen = 0n;
  let sent = 0n;
  let cooldown: ReturnType<typeof setTimeout> | undefined;

  const sendSeen = () => {
    const previous = sent;
    const value = seen;
    sent = value;
    send(value.toString()).then(undefined, () => {
      if (sent === value) sent = previous;
    });
  };

  const flush = () => {
    if (seen <= sent || cooldown !== undefined) return;
    sendSeen();
    cooldown = setTimeout(() => {
      cooldown = undefined;
      flush();
    }, delayMs);
  };

  const stopDwell = (row: Row) => {
    if (row.dwell === undefined) return;
    clearTimeout(row.dwell);
    row.dwell = undefined;
  };

  const markRead = (row: Row) => {
    row.read = true;
    if (row.seq > seen) seen = row.seq;
  };

  const startDwell = (row: Row) => {
    if (row.read || row.dwell !== undefined) return;
    row.readAt = Date.now() + delayMs;
    row.dwell = setTimeout(() => {
      // Rows whose second is up as well are read with this one, so they go out in one mark.
      const now = Date.now();
      for (const other of rows.values()) {
        if (other.dwell !== undefined && other !== row && other.readAt <= now) {
          stopDwell(other);
          markRead(other);
        }
      }
      row.dwell = undefined;
      markRead(row);
      flush();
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
      if (current) return;
      const row: Row = { seq: BigInt(seq), readAt: 0, read: false };
      rows.set(element, row);
      if (active) startDwell(row);
    },
    setActive(next) {
      active = next;
      for (const row of rows.values()) {
        if (next) startDwell(row);
        else stopDwell(row);
      }
      if (next) flush();
    },
    dispose() {
      for (const row of rows.values()) stopDwell(row);
      rows.clear();
      if (cooldown !== undefined) clearTimeout(cooldown);
      cooldown = undefined;
      if (seen > sent) sendSeen();
    },
  };
}
