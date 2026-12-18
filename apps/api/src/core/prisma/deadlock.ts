import { Prisma } from '../../generated/prisma/client.js';

/** Prisma's code for a transaction aborted by a write conflict or a deadlock (ORM statements). */
const WRITE_CONFLICT = 'P2034';
/** Prisma's code for a failed raw query; the PostgreSQL SQLSTATE lives in `meta.driverAdapterError`. */
const RAW_QUERY_ERROR = 'P2010';
/** PostgreSQL SQLSTATE for `deadlock_detected`. */
const PG_DEADLOCK = '40P01';

interface DriverConflictCause {
  originalCode?: string;
  kind?: string;
}

/**
 * True when PostgreSQL aborted the transaction as a deadlock victim (`40P01`) or a serialization
 * write conflict. With the pg driver adapter Prisma 7 reports ORM statements as P2034 and
 * `$queryRaw` as P2010, carrying the SQLSTATE in `meta.driverAdapterError.cause`. The whole
 * transaction was rolled back, so nothing of it (membership changes, task events, outbox rows)
 * committed.
 */
export function isDeadlockError(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === WRITE_CONFLICT) return true;
  if (error.code !== RAW_QUERY_ERROR) return false;
  const meta = error.meta as { driverAdapterError?: { cause?: DriverConflictCause } } | undefined;
  const cause = meta?.driverAdapterError?.cause;
  return cause?.originalCode === PG_DEADLOCK || cause?.kind === 'TransactionWriteConflict';
}

/** Pauses before each retry of a deadlocked operation: short, bounded, and out of lockstep. */
const DEADLOCK_RETRY_DELAYS_MS: readonly number[] = [25, 100, 250];

/**
 * Runs `operation` again when PostgreSQL picks its transaction as a `40P01` deadlock victim.
 * `operation` must be the whole unit of work — pre-transaction access checks, the transaction with
 * its in-transaction outbox write, and nothing committed outside it — so a retry re-reads every
 * fact under fresh locks and commits at most once. Post-commit side effects (socket publishes)
 * belong after `withDeadlockRetry` returns.
 */
export async function withDeadlockRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const delay = DEADLOCK_RETRY_DELAYS_MS[attempt];
      if (!isDeadlockError(error) || delay === undefined) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
