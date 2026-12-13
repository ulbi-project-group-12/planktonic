import { Module } from '@nestjs/common';
import { AiRequestsController } from './ai-requests.controller.js';
import { AiRequestsService } from './ai-requests.service.js';

/** The AI assistant's REST surface (phase 13). The worker side lives in `WorkerModule`. */
@Module({
  controllers: [AiRequestsController],
  providers: [AiRequestsService],
})
export class AiModule {}
