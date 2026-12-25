// Forces two requests into one lock order, so a deadlock spec does not depend on chance (UL-895).
import type { PrismaClient } from '../../../src/generated/prisma/client.js';
import { LOCK_HOLD_TIMEOUT_MS, waitFor } from './wait.js';

/** A backend that waits for a lock `pid` holds, or null. */
export async function waitingOn(prisma: PrismaClient, pid: number): Promise<number | null> {
  const [row] = await prisma.$queryRaw<{ pid: number | null }[]>`
    SELECT max(pid) AS pid FROM pg_stat_activity
    WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
  return row?.pid ?? null;
}

/**
 * Starts `write`, a request of `userId` that locks its channel and then share-locks its author's
 * user row (`MessagesRepository.readSendFacts`), and stops it between the two: this transaction
 * holds that user row. `other` then runs until it answers or waits for `write`; only then does
 * `write` go on. If the two take their locks in opposite orders, both are now inside the cycle and
 * Postgres aborts one of them.
 *
 * Both callbacks must send their request with an `Authorization` header made beforehand: a new
 * session of `userId` locks the same user row and would wait here in place of the request.
 */
export async function raceUnderChannelLock(
  prisma: PrismaClient,
  userId: string,
  write: () => Promise<Response>,
  other: () => Promise<Response>,
): Promise<{ write: Response; other: Response }> {
  let writing: Promise<Response> | undefined;
  let running: Promise<Response> | undefined;
  try {
    await prisma.$transaction(
      async (tx) => {
        // NO KEY UPDATE stops the FOR SHARE of `write`, not the foreign key checks of `other`.
        const [holder] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid FROM users WHERE id = ${userId}::uuid
          FOR NO KEY UPDATE`;
        writing = write();
        let writePid: number | null = null;
        await waitFor(async () => {
          writePid = await waitingOn(prisma, holder!.pid);
          if (writePid === null) throw new Error('The write does not wait for the user row yet');
        });

        let settled = false;
        running = other();
        void running.then(
          () => (settled = true),
          () => (settled = true),
        );
        await waitFor(async () => {
          if (!settled && (await waitingOn(prisma, writePid!)) === null) {
            throw new Error('The other request neither answered nor waits for the write yet');
          }
        });
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );
    return { write: await writing!, other: await running! };
  } finally {
    await writing?.catch(() => {});
    await running?.catch(() => {});
  }
}
