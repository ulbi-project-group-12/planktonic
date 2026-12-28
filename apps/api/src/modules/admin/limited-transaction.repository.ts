import type { Prisma } from '../../generated/prisma/client.js';
import type { PrismaService } from '../../core/prisma/prisma.service.js';

/**
 * The limit of one statement. Prisma's own 5 s limit is for the whole transaction, so two slow
 * statements in a row can pass this one and still be ended by Prisma.
 */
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
