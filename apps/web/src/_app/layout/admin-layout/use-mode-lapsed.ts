import { useEffect, useState } from 'react';

/** How often the api is asked again once the deadline has passed (`AdminModeTimer`). */
export const EXPIRED_RECHECK_MS = 5_000;
/** Time for such a question to be asked and answered before what it covers is hidden. */
const ANSWER_GRACE_MS = 3_000;

interface Probe {
  /** The deadline the api gave with an open mode; null when there is none. */
  expiresAt: string | null;
  /** When the api last answered, by this browser's clock. */
  answeredAt: number;
  failed: boolean;
}

/**
 * Whether the mode's time is over and the api has not said lately that it is still open. The
 * deadline is read by this browser's clock, which may run ahead of the api's: an answer given
 * after it counts as "still open" until the next one is due.
 */
export function useModeLapsed({ expiresAt, answeredAt, failed }: Probe): boolean {
  const deadline = expiresAt === null ? Number.POSITIVE_INFINITY : Date.parse(expiresAt);
  const trustedUntil =
    (answeredAt >= deadline ? answeredAt + EXPIRED_RECHECK_MS : deadline) + ANSWER_GRACE_MS;

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    // Nothing to wait for: no deadline, or both moments are behind.
    if (!Number.isFinite(trustedUntil) || now >= trustedUntil) return;
    const next = [deadline, trustedUntil].find((moment) => moment > Date.now());
    const id = window.setTimeout(
      () => {
        setNow(Date.now());
      },
      next === undefined ? 0 : next - Date.now(),
    );
    return () => {
      window.clearTimeout(id);
    };
  }, [deadline, trustedUntil, now]);

  return now >= deadline && (failed || now >= trustedUntil);
}
