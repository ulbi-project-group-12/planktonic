/** Marks are batched: at most one request per channel per second, with the highest seq seen. */
export const MARK_READ_DELAY_MS = 1_000;

export interface ReadTracker {
  /** A message row entered (`onScreen`) or left the viewport of the feed. */
  update(row: object, seq: string, onScreen: boolean): void;
  /** The tab became visible and focused (`true`), or hidden or blurred (`false`). */
  setActive(active: boolean): void;
  /** Sends a pending mark now (leaving the channel) and stops the tracker. */
  dispose(): void;
}

/**
 * When a message counts as read (UL-231, architecture §4.5: delivered is not read): it is on
 * screen in the feed while the tab is visible and its window has focus. A tab that is visible but
 * not focused (a second monitor) does not read: the person may be looking elsewhere, and a message
 * left unread there is cheaper than one wrongly marked read. Messages that arrived while the tab
 * was in the background stay unread until the person comes back and they are on screen.
 *
 * The tracker keeps the rows currently on screen and the highest seq seen while active; the first
 * new seq starts a `MARK_READ_DELAY_MS` timer, and when it fires the highest seq seen so far goes
 * out — one request per second at most, never a smaller seq than one already sent.
 */
export function createReadTracker(
  send: (seq: string) => void,
  { active: initiallyActive, delayMs = MARK_READ_DELAY_MS }: { active: boolean; delayMs?: number },
): ReadTracker {
  const onScreen = new Map<object, bigint>();
  let active = initiallyActive;
  let seen = 0n;
  let sent = 0n;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    timer = undefined;
    if (seen <= sent) return;
    sent = seen;
    send(seen.toString());
  };

  const collect = () => {
    if (!active) return;
    for (const seq of onScreen.values()) if (seq > seen) seen = seq;
    if (seen > sent && timer === undefined) timer = setTimeout(flush, delayMs);
  };

  return {
    update(row, seq, visible) {
      if (visible) onScreen.set(row, BigInt(seq));
      else onScreen.delete(row);
      collect();
    },
    setActive(next) {
      active = next;
      collect();
    },
    dispose() {
      if (timer !== undefined) clearTimeout(timer);
      flush();
      onScreen.clear();
    },
  };
}
