import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { QueueModule } from '../../core/queue/queue.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { GithubDeliveryRepository } from './github-delivery.repository.js';
import { GithubEventRouter } from './github-event-router.js';
import { GithubWebhookProcessor } from './github-webhook.processor.js';
import { PullRequestEventsHandler } from './pull-requests/pull-request-events.handler.js';
import { PullRequestsRepository } from './pull-requests/pull-requests.repository.js';

/**
 * The GitHub integration's worker side (UL-319): imported by `WorkerModule` only, never by the
 * api. Event handlers (`@HandlesGithubEvent`) go in `providers` here, or in a module imported
 * here; `GithubEventRouter` finds them.
 */
@Module({
  imports: [DiscoveryModule, QueueModule.forFeature(QUEUES.githubWebhook)],
  providers: [
    GithubDeliveryRepository,
    GithubEventRouter,
    GithubWebhookProcessor,
    PullRequestEventsHandler,
    PullRequestsRepository,
  ],
})
export class GithubWorkerModule {}
