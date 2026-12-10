import { Module } from '@nestjs/common';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { QueueDebugController } from './queue-debug.controller.js';
import { QueueDebugService } from './queue-debug.service.js';

/**
 * The api side of the diagnostic queue: the route and the producer. Its processor,
 * `QueueDebugProcessor`, is registered in `WorkerModule`, never here.
 */
@Module({
  imports: [QueueModule.forFeature(QUEUES.debugPing)],
  controllers: [QueueDebugController],
  providers: [QueueDebugService],
})
export class QueueDebugModule {}
