import { Module } from '@nestjs/common';
import { MetricsModule } from '../../../core/metrics/metrics.module.js';
import { QUEUES } from '../../../core/queue/queue-names.js';
import { QueueModule } from '../../../core/queue/queue.module.js';
import { AiRequestsRepository } from '../ai-requests.repository.js';
import { AiRequestSweepProcessor } from './ai-request-sweep.processor.js';

/** The sweep of AI requests whose job is lost (UL-847). Imported by WorkerModule only. */
@Module({
  imports: [MetricsModule, QueueModule.forFeature(QUEUES.aiGenerate, QUEUES.aiRequestSweep)],
  providers: [AiRequestsRepository, AiRequestSweepProcessor],
})
export class AiRequestSweepModule {}
