/** How long the rows of a list that has just scrolled may still change their height. */
const SETTLE_MS = 300;
/** A list that opens shows its rows some frames later, a slow device much later. */
const MAX_WAIT_MS = 3_000;

/**
 * A list centres a message by its height, so one taller than the list shows its middle. For such a
 * row `toStart` is called, until it has stayed at its start for a moment: the list repeats its own
 * scroll while rows are being measured. A row that fits is left alone. Input of the reader's ends
 * it. Returns the way to stop.
 */
export function showStartOfTallRow(
  list: HTMLElement,
  selector: string,
  toStart: () => void,
  onDone?: () => void,
): () => void {
  const startedAt = performance.now();
  let shownAt: number | undefined;
  let frame = 0;
  const input = new AbortController();
  const stop = () => {
    cancelAnimationFrame(frame);
    input.abort();
  };
  const finish = () => {
    stop();
    onDone?.();
  };
  const look = () => {
    const now = performance.now();
    const message = list.querySelector(selector);
    // A list that is only opening keeps its rows hidden: its first scroll is still to come.
    if (message && getComputedStyle(message).visibility !== 'hidden') {
      shownAt ??= now;
      const row = (message.closest('[data-item-index]') ?? message).getBoundingClientRect();
      const offset = row.top - list.getBoundingClientRect().top;
      if (row.height > list.clientHeight && Math.abs(offset) > 1) toStart();
    } else {
      shownAt = undefined;
    }
    if (now - (shownAt ?? now) > SETTLE_MS || now - startedAt > MAX_WAIT_MS) {
      finish();
    } else {
      frame = requestAnimationFrame(look);
    }
  };
  for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    list.addEventListener(type, finish, { passive: true, signal: input.signal });
  }
  frame = requestAnimationFrame(look);
  return stop;
}
