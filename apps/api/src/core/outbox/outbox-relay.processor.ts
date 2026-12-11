import { InjectQueue, Processor } from '@nestjs/bullmq';
import type { OnApplicationBootstrap } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { QUEUES } from '../queue/queue-names.js';
import { QueueProcessor } from '../queue/queue-processor.js';
import { OutboxRelayService } from './outbox-relay.service.js';

/** The job scheduler's id: one per deployment, whatever the number of workers. */
export const OUTBOX_RELAY_SCHEDULER = 'outbox-relay';

/** How often the relay runs: an event reaches its queue within about this long. */
export const OUTBOX_RELAY_EVERY_MS = 2_000;

export interface OutboxRelayResult {
  relayed: number;
}

/**
 * The `outbox.relay` queue (UL-256, STACK §10): a BullMQ job scheduler adds a `relay` job every
 * 2 s, and whichever worker takes it moves the waiting outbox rows to their queues. Every worker
 * upserts the same scheduler at startup, which leaves one schedule, not one per worker. Two relay
 * jobs running at once (two workers) take different rows: FOR UPDATE SKIP LOCKED.
 *
 * A provider of `WorkerModule` only.
 */
@Processor(QUEUES.outboxRelay)
export class OutboxRelayProcessor extends QueueProcessor implements OnApplicationBootstrap {
  constructor(
    private readonly relayService: OutboxRelayService,
    @InjectQueue(QUEUES.outboxRelay) private readonly queue: Queue,
  ) {
    super();
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.queue.upsertJobScheduler(
      OUTBOX_RELAY_SCHEDULER,
      { every: OUTBOX_RELAY_EVERY_MS },
      // Relay runs carry no data worth keeping: the outbox rows are the record.
      { name: 'relay', opts: { removeOnComplete: true, removeOnFail: { count: 100 } } },
    );
  }

  async process(): Promise<OutboxRelayResult> {
    return { relayed: await this.relayService.relay() };
  }
}
