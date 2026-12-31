import { Module } from '@nestjs/common';
import { MailModule } from '../../core/mail/mail.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { AccountLetterProcessor } from './account-letter.processor.js';
import { AccountLetterRepository } from './account-letter.repository.js';
import { AccountLetterService } from './account-letter.service.js';

/** The worker side of a ban (UL-565), imported by WorkerModule only: the letters to the user. */
@Module({
  imports: [MailModule, QueueModule.forFeature(QUEUES.accountLetter)],
  providers: [AccountLetterRepository, AccountLetterService, AccountLetterProcessor],
})
export class AccountLetterWorkerModule {}
