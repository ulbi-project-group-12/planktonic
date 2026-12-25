import { PRODUCT_SLUG } from '@app/config/product';
import type { RefreshReason } from './http-client';

/**
 * How long nobody asks for a session refresh after one failed for a moment (UL-940): 2 s, 4 s, 8 s,
 * 16 s, then every 30 s, or what the server's `Retry-After` says, up to 5 minutes. Up to a quarter
 * more is added, so that all browsers do not come back at once.
 *
 * The pause is shared by the tabs of a browser and is read under the session lock, so an outage
 * costs one refresh per pause, however many requests and tabs wait for it.
 *
 * What the person sends (UL-940) does not sit the pause out: it may ask 2 s after the last failure,
 * after a 429 `max(2 s, min(Retry-After, 30 s))`. Its failure does not make the pause longer, and no
 * later failure makes that wait shorter.
 */
const FIRST_PAUSE_MS = 2_000;
const LONGEST_PAUSE_MS = 30_000;
const WRITE_PAUSE_MS = 2_000;
const LONGEST_WRITE_PAUSE_MS = 30_000;
const LONGEST_RETRY_AFTER_MS = 5 * 60_000;
const SPREAD = 0.25;
/** Nothing here writes a longer one: the clock was moved. */
const LONGEST_MS = LONGEST_RETRY_AFTER_MS * (1 + SPREAD);

export const REFRESH_PAUSE_KEY = `__${PRODUCT_SLUG}_refresh_pause`;

interface Pause {
  until: number;
  /** From when a write of the person may ask. */
  writeFrom: number;
  failures: number;
}

/** Used only when the storage cannot be written (e.g. private mode): the pause of this tab. */
let ownPause: Pause | undefined;

function readPause(): Pause | undefined {
  if (ownPause) return ownPause;
  try {
    const stored = JSON.parse(localStorage.getItem(REFRESH_PAUSE_KEY) ?? 'null') as Pause | null;
    return typeof stored?.until === 'number' &&
      typeof stored.writeFrom === 'number' &&
      typeof stored.failures === 'number'
      ? stored
      : undefined;
  } catch {
    return undefined;
  }
}

/** Milliseconds until the next refresh may be sent; 0 when it may be sent now. */
export function refreshPauseLeft(reason: RefreshReason = 'background'): number {
  if (reason === 'page') return 0;
  const pause = readPause();
  const left = ((reason === 'write' ? pause?.writeFrom : pause?.until) ?? 0) - Date.now();
  return left > 0 && left <= LONGEST_MS ? left : 0;
}

/** A refresh failed for a moment: starts the next pause, longer than the one before it. */
export function pauseRefresh(retryAfterMs = 0, limited = false): void {
  const now = Date.now();
  const last = readPause();
  const left = refreshPauseLeft();
  // A failure long after the last pause is a new outage.
  const failures =
    last && Math.abs(now - last.until) < LONGEST_MS ? last.failures + (left > 0 ? 0 : 1) : 1;
  const pause = Math.max(
    left > 0 ? 0 : Math.min(FIRST_PAUSE_MS * 2 ** (failures - 1), LONGEST_PAUSE_MS),
    Math.min(retryAfterMs, LONGEST_RETRY_AFTER_MS),
  );
  const next = {
    until: now + Math.max(left, pause * (1 + SPREAD * Math.random())),
    writeFrom:
      now +
      Math.max(
        WRITE_PAUSE_MS,
        limited ? Math.min(retryAfterMs, LONGEST_WRITE_PAUSE_MS) : 0,
        refreshPauseLeft('write'),
      ),
    failures,
  };
  try {
    localStorage.setItem(REFRESH_PAUSE_KEY, JSON.stringify(next));
    ownPause = undefined;
  } catch {
    ownPause = next;
  }
}

export function endRefreshPause(): void {
  ownPause = undefined;
  try {
    localStorage.removeItem(REFRESH_PAUSE_KEY);
  } catch {
    // Ignore storage failures.
  }
}
