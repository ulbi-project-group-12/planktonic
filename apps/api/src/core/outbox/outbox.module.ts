import { Global, Module } from '@nestjs/common';
import { OutboxRepository } from './outbox.repository.js';
import { OutboxService } from './outbox.service.js';

/**
 * The writing side of the outbox (UL-256): global, so any service can add an event inside its
 * transaction. The relay that moves rows to queues runs in the worker only (WorkerModule).
 */
@Global()
@Module({
  providers: [OutboxRepository, OutboxService],
  exports: [OutboxService, OutboxRepository],
})
export class OutboxModule {}
