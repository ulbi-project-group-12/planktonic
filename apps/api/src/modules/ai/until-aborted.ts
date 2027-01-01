import { AiRunStuckError } from './ai-errors.js';

/** How long a run that was stopped may take to end by itself. */
export const AI_ABORT_GRACE_MS = 5_000;

/**
 * A whole run, which holds a slot of the worker. It ends by itself when `signal` aborts, and then knows
 * what it has spent, so it is given {@link AI_ABORT_GRACE_MS}. After that it is left behind: whatever
 * hangs in it, the slot comes back.
 */
export async function endedByAbort<T>(signal: AbortSignal, run: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const stuck = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      timer = setTimeout(() => {
        reject(new AiRunStuckError());
      }, AI_ABORT_GRACE_MS);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([stuck, run]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * `work`, or a rejection as soon as `signal` aborts (the run's deadline or a cancel). For work that
 * takes no signal, such as a Prisma query: it is left to end by itself, its outcome ignored.
 */
export async function untilAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  let stop: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    stop = () => {
      reject(new Error('AI run aborted'));
    };
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([aborted, work]);
  } finally {
    if (stop) signal.removeEventListener('abort', stop);
  }
}
