import { Prisma } from '../../generated/prisma/client.js';

/** Prisma's code for a failed raw query; the PostgreSQL SQLSTATE lives in `meta.driverAdapterError`. */
const RAW_QUERY_ERROR = 'P2010';
/** Prisma's code for everything about an interactive transaction, its time limit included. */
const TRANSACTION_ERROR = 'P2028';
/** PostgreSQL SQLSTATE for `query_canceled`, what `statement_timeout` ends a statement with. */
const PG_QUERY_CANCELED = '57014';
/** The plain error of pg-pool when no connection became free in `connectionTimeoutMillis`. */
const POOL_WAIT_MESSAGE = 'timeout exceeded when trying to connect';

/**
 * True when a raw query was cut off by `statement_timeout`, or its interactive transaction outlived
 * its own `timeout`. PostgreSQL has rolled the transaction back or Prisma does, so the pooled
 * connection goes back clean.
 */
export function isQueryTimeout(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === TRANSACTION_ERROR) return error.meta?.timeout !== undefined;
  if (error.code !== RAW_QUERY_ERROR) return false;
  const meta = error.meta as
    { driverAdapterError?: { cause?: { originalCode?: string } } } | undefined;
  return meta?.driverAdapterError?.cause?.originalCode === PG_QUERY_CANCELED;
}

/**
 * True when every connection of the pool stayed busy. A database that cannot be reached is another
 * error, so an outage never looks like a queue.
 */
export function isPoolWaitTimeout(error: unknown): boolean {
  return error instanceof Error && error.message === POOL_WAIT_MESSAGE;
}
