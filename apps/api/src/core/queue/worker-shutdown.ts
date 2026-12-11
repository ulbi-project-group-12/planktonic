/** The signals a container stop (SIGTERM) and Ctrl+C in `pnpm dev` (SIGINT) send the worker. */
export const WORKER_SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT'] as const;

export type WorkerShutdownSignal = (typeof WORKER_SHUTDOWN_SIGNALS)[number];

/** The part of `process` the deadline uses, so a test can pass its own. */
export interface ShutdownProcess {
  once(signal: WorkerShutdownSignal, listener: () => void): unknown;
  removeListener(signal: WorkerShutdownSignal, listener: () => void): unknown;
  exit(code: number): never;
}

export interface ShutdownDeadlineOptions {
  /** WORKER_SHUTDOWN_TIMEOUT_MS: how long the graceful close may take. */
  timeoutMs: number;
  /** Told which signal started the shutdown and how long the jobs in flight have. */
  onSignal: (signal: WorkerShutdownSignal, timeoutMs: number) => void;
  /** Told the close took too long, right before the process exits. */
  onTimeout: (timeoutMs: number) => void;
  proc?: ShutdownProcess;
}

/**
 * Exit code when the deadline cuts the close short. Not 0: the shutdown did not finish, and a
 * process supervisor or the logs should be able to tell it from a clean stop.
 */
export const SHUTDOWN_TIMEOUT_EXIT_CODE = 1;

/**
 * Bounds the worker's graceful shutdown (UL-255). Nest's shutdown hooks (`enableShutdownHooks`)
 * close the app on SIGTERM: @nestjs/bullmq's `onModuleDestroy` calls `worker.close()`, which stops
 * taking jobs and then waits for the jobs in flight with no limit. A job that outlives the
 * container's stop_grace_period would then end in SIGKILL, with nothing logged.
 *
 * This arms a timer on the first shutdown signal. If the close has not ended the process when it
 * fires, the process exits here: the jobs still running keep their lock in Redis until it expires
 * (lockDuration), and a worker started afterwards finds them stalled and runs them again. That is
 * why every processor must be idempotent.
 *
 * Returns a function that removes the signal listeners and clears an armed timer.
 */
export function armShutdownDeadline(options: ShutdownDeadlineOptions): () => void {
  const proc: ShutdownProcess = options.proc ?? process;
  let timer: NodeJS.Timeout | undefined;

  const listeners = WORKER_SHUTDOWN_SIGNALS.map((signal) => {
    const listener = (): void => {
      if (timer !== undefined) return;
      options.onSignal(signal, options.timeoutMs);
      timer = setTimeout(() => {
        options.onTimeout(options.timeoutMs);
        proc.exit(SHUTDOWN_TIMEOUT_EXIT_CODE);
      }, options.timeoutMs);
      // A clean close ends the process itself (process.exit(0) in Nest's hook); the timer must
      // never be what keeps it alive.
      timer.unref();
    };
    proc.once(signal, listener);
    return { signal, listener };
  });

  return () => {
    for (const { signal, listener } of listeners) proc.removeListener(signal, listener);
    if (timer !== undefined) clearTimeout(timer);
  };
}
