import { Module } from '@nestjs/common';
import { GithubAppService } from './github-app.service.js';
import { GithubWebhookController } from './github-webhook.controller.js';

/**
 * The GitHub integration (phase 10, architecture §8): the App client and the webhook entry point.
 * Installation and PR links build on `GithubAppService`.
 */
@Module({
  controllers: [GithubWebhookController],
  providers: [GithubAppService],
  exports: [GithubAppService],
})
export class GithubModule {}
