import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** An unrelayed outbox row, as the relay reads it. */
export interface OutboxRow {
  id: string;
  type: string;
  payload: unknown;
}

/** How long a relay batch may hold its rows locked: the enqueue of one batch takes milliseconds. */
const RELAY_TRANSACTION_TIMEOUT_MS = 15_000;

/**
 * The outbox table (UL-256). Rows are written only through the caller's transaction (`insert`),
 * and moved by the relay (`relayBatch`); nothing deletes them yet (a cleanup of old processed rows
 * comes when the table needs it: the partial index keeps the relay fast meanwhile).
 */
@Injectable()
export class OutboxRepository {
  constructor(private readonly prisma: PrismaService) {}

  async insert(
    tx: Prisma.TransactionClient,
    row: { type: string; payload: Prisma.InputJsonValue },
  ): Promise<{ id: string }> {
    return tx.outbox.create({ data: row, select: { id: true } });
  }

  async insertMany(
    tx: Prisma.TransactionClient,
    rows: { id: string; type: string; payload: Prisma.InputJsonValue }[],
  ): Promise<void> {
    await tx.outbox.createMany({ data: rows });
  }

  /**
   * Takes up to `limit` unrelayed rows of the given types, oldest first, hands them to `enqueue`
   * and marks them processed, all in one transaction.
   *
   * `FOR UPDATE SKIP LOCKED`: a second relay running at the same time (two workers) skips the rows
   * this one holds and takes the next ones, so no row is enqueued by two relays at once. If
   * `enqueue` or the update fails, the transaction rolls back and the rows wait for the next run;
   * jobs already added keep `jobId = outbox.id`, so adding them again changes nothing.
   *
   * Returns how many rows were relayed.
   */
  async relayBatch(
    types: readonly string[],
    limit: number,
    enqueue: (rows: OutboxRow[]) => Promise<void>,
  ): Promise<number> {
    if (types.length === 0) return 0;
    return this.prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<OutboxRow[]>`
          SELECT id::text AS id, type, payload
          FROM outbox
          WHERE processed_at IS NULL AND type = ANY(${[...types]}::text[])
          ORDER BY created_at, id
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED`;
        if (rows.length === 0) return 0;
        await enqueue(rows);
        const ids = rows.map((row) => row.id);
        await tx.$executeRaw`
          UPDATE outbox SET processed_at = now() WHERE id = ANY(${ids}::uuid[])`;
        return rows.length;
      },
      { timeout: RELAY_TRANSACTION_TIMEOUT_MS },
    );
  }
}
