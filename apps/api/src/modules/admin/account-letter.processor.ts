import { Processor } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { OUTBOX_EVENTS } from '../../core/outbox/outbox-events.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueProcessor } from '../../core/queue/queue-processor.js';
import { AccountLetterService } from './account-letter.service.js';

/** Letters about a ban and an unban (UL-565). Provider of `AccountLetterWorkerModule` only. */
@Processor(QUEUES.accountLetter)
export class AccountLetterProcessor extends QueueProcessor {
  constructor(private readonly letters: AccountLetterService) {
    super();
  }

  async process(job: Job<unknown>): Promise<void> {
    await this.letters.deliver(OUTBOX_EVENTS['user.account_letter'].payload.parse(job.data));
  }
}
