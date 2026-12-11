import { Module } from '@nestjs/common';
import { QueueModule } from '../../core/queue/queue.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { GithubDeliveryRepository } from './github-delivery.repository.js';
import { GithubDeliveryService } from './github-delivery.service.js';
import { GithubAppService } from './github-app.service.js';
import { GithubWebhookController } from './github-webhook.controller.js';

/**
 * The GitHub integration (phase 10, architecture §8): the App client and the webhook entry point.
 * Installation and PR links build on `GithubAppService`.
 */
@Module({
  imports: [QueueModule.forFeature(QUEUES.githubWebhook)],
  controllers: [GithubWebhookController],
  providers: [GithubAppService, GithubDeliveryRepository, GithubDeliveryService],
  exports: [GithubAppService],
})
export class GithubModule {}
