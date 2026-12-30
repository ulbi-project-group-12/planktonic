import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client.js';
import { OUTBOX_EVENTS, type OutboxEventType, type OutboxPayload } from './outbox-events.js';
import { OutboxRepository } from './outbox.repository.js';

export class OutboxOutsideTransactionError extends Error {
  constructor() {
    super(
      'OutboxService.add must run inside the transaction of the change it follows: pass the ' +
        'transaction client of prisma.$transaction(async (tx) => …), not PrismaService',
    );
    this.name = 'OutboxOutsideTransactionError';
  }
}

/**
 * Reliable side effects (UL-256, STACK §4.3 "Commit, then emit"). A service that must start a job
 * after its change writes an outbox row with `add`, in the same transaction as the change: the row
 * commits or rolls back with it. The worker's relay then moves the row to the event's queue
 * (outbox-relay.service.ts) within about 2 seconds.
 *
 * Delivery is at least once: the job gets `jobId = outbox.id`, so one row gives one job in the
 * queue, but a job can still run twice (a worker stopped mid-job, UL-255). Processors must be
 * idempotent; `job.id` (the outbox id) is the key to deduplicate on. Never the row itself: it is
 * deleted 7 days after it was relayed (UL-901).
 */
@Injectable()
export class OutboxService {
  constructor(private readonly repository: OutboxRepository) {}

  async add<Type extends OutboxEventType>(
    tx: Prisma.TransactionClient,
    type: Type,
    payload: OutboxPayload<Type>,
  ): Promise<{ id: string }> {
    // The root client has $connect, a transaction client does not (see AuditService.record):
    // through the root client the row would commit even if the change rolled back.
    if ('$connect' in tx) throw new OutboxOutsideTransactionError();
    const valid = OUTBOX_EVENTS[type].payload.parse(payload) as Prisma.InputJsonValue;
    return this.repository.insert(tx, { type, payload: valid });
  }

  /**
   * `add` for many rows of one type in a single insert. The caller mints the ids (UUIDv7), so it
   * can store each one next to its own row without matching the inserted rows back. Not another kind
   * of UUID: the clean-up finds old rows by the time in the id, and would leave such a row for ever.
   */
  async addMany<Type extends OutboxEventType>(
    tx: Prisma.TransactionClient,
    type: Type,
    rows: readonly { id: string; payload: OutboxPayload<Type> }[],
  ): Promise<void> {
    if ('$connect' in tx) throw new OutboxOutsideTransactionError();
    const schema = OUTBOX_EVENTS[type].payload;
    await this.repository.insertMany(
      tx,
      rows.map(({ id, payload }) => ({
        id,
        type,
        payload: schema.parse(payload),
      })),
    );
  }
}
