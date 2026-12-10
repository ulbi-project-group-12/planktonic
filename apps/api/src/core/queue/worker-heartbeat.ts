import { writeFile } from 'node:fs/promises';

/** How often the worker touches its heartbeat file. The healthcheck allows three misses. */
export const WORKER_HEARTBEAT_INTERVAL_MS = 10_000;

/**
 * The worker's liveness signal for Docker (UL-257). The worker has no HTTP port, so once it has
 * started (its BullMQ Workers are running) it writes the current time to a file every 10 s; the
 * container healthcheck fails when the file is missing or older than 30 s. A worker that is still
 * starting, crashed or has a blocked event loop is not healthy, so `scripts/deploy.sh` does not
 * stop the old worker for it.
 *
 * Returns a function that stops the heartbeat. A failed write is reported once per failure streak
 * through `onError` and never stops the worker.
 */
export function startHeartbeat(
  path: string,
  onError: (error: unknown) => void,
  intervalMs = WORKER_HEARTBEAT_INTERVAL_MS,
): () => void {
  let failing = false;
  const beat = (): void => {
    writeFile(path, new Date().toISOString()).then(
      () => {
        failing = false;
      },
      (error: unknown) => {
        if (!failing) onError(error);
        failing = true;
      },
    );
  };
  beat();
  const timer = setInterval(beat, intervalMs);
  // Never what keeps the process alive: a closed worker exits with the timer still set.
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
