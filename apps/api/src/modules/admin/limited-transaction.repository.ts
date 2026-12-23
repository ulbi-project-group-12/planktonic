import type { Prisma } from '../../generated/prisma/client.js';
import type { PrismaService } from '../../core/prisma/prisma.service.js';

/** Below Prisma's own 5 s transaction limit: Postgres stops the query before the client gives up. */
const STATEMENT_TIMEOUT_MS = 4000;

/** Runs `work` in one transaction with a time limit on each of its statements. */
export function limitedTransaction<T>(
  prisma: PrismaService,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    // set_config(..., true) is SET LOCAL with a bind parameter, as in prisma.health.ts.
    await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true)`;
    return work(tx);
  });
}
