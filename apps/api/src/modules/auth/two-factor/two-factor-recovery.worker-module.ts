import { Module } from '@nestjs/common';
import { MailModule } from '../../../core/mail/mail.module.js';
import { QUEUES } from '../../../core/queue/queue-names.js';
import { QueueModule } from '../../../core/queue/queue.module.js';
import { RateLimitModule } from '../../../core/rate-limit/rate-limit.module.js';
import { VoiceWorkerModule } from '../../voice/voice.worker-module.js';
import { TwoFactorRecoveryProcessor } from './two-factor-recovery.processor.js';
import { TwoFactorRecoveryQueue } from './two-factor-recovery.queue.js';
import { TwoFactorRecoveryRepository } from './two-factor-recovery.repository.js';
import { TwoFactorRecoveryService } from './two-factor-recovery.service.js';

/**
 * The worker side of UL-486, imported by WorkerModule only. It shares the service and repository
 * with the api but none of the HTTP module: controllers and guards stay in AuthModule.
 */
@Module({
  imports: [
    MailModule,
    RateLimitModule,
    QueueModule.forFeature(QUEUES.twoFactorRecovery),
    // A completed recovery ends sessions, and their calls with them (UL-1098).
    VoiceWorkerModule,
  ],
  providers: [
    TwoFactorRecoveryRepository,
    TwoFactorRecoveryService,
    TwoFactorRecoveryQueue,
    TwoFactorRecoveryProcessor,
  ],
})
export class TwoFactorRecoveryWorkerModule {}
