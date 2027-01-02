import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { AccessModule } from '../../core/access/access.module.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { GithubDeliveryRepository } from './github-delivery.repository.js';
import { GithubDeliverySweepProcessor } from './github-delivery-sweep.processor.js';
import { GithubEventRouter } from './github-event-router.js';
import { GithubWebhookProcessor } from './github-webhook.processor.js';
import {
  InstallationHandler,
  InstallationRepositoriesHandler,
  LostConnections,
} from './installation-events.handler.js';
import { InstallationEventsRepository } from './installation-events.repository.js';
import { NotificationsWorkerModule } from '../notifications/notifications.worker-module.js';
import { AutomaticMovesRepository } from './pull-requests/automatic-moves.repository.js';
import { CheckSuiteHandler } from './pull-requests/check-suite.handler.js';
import { PullRequestEventsHandler } from './pull-requests/pull-request-events.handler.js';
import { PullRequestMessageRepository } from './pull-requests/pull-request-message.repository.js';
import { PullRequestMessageService } from './pull-requests/pull-request-message.service.js';
import { PullRequestReviewHandler } from './pull-requests/pull-request-review.handler.js';
import { PullRequestStatusRepository } from './pull-requests/pull-request-status.repository.js';
import { PullRequestsRepository } from './pull-requests/pull-requests.repository.js';
import { ReviewRequestNotificationsRepository } from './pull-requests/review-request-notifications.repository.js';
import { TaskPullRequestsNotifier } from './pull-requests/task-pull-requests.notifier.js';
import { TaskPullRequestsRepository } from './pull-requests/task-pull-requests.repository.js';

/**
 * The GitHub integration's worker side (UL-319): imported by `WorkerModule` only, never by the
 * api. Event handlers (`@HandlesGithubEvent`) go in `providers` here, or in a module imported
 * here; `GithubEventRouter` finds them.
 */
@Module({
  imports: [
    AccessModule,
    DiscoveryModule,
    NotificationsWorkerModule,
    QueueModule.forFeature(QUEUES.githubWebhook, QUEUES.githubDeliverySweep),
  ],
  providers: [
    AutomaticMovesRepository,
    CheckSuiteHandler,
    GithubDeliveryRepository,
    GithubDeliverySweepProcessor,
    GithubEventRouter,
    GithubWebhookProcessor,
    InstallationEventsRepository,
    InstallationHandler,
    InstallationRepositoriesHandler,
    LostConnections,
    PullRequestEventsHandler,
    PullRequestMessageRepository,
    PullRequestMessageService,
    PullRequestReviewHandler,
    PullRequestStatusRepository,
    PullRequestsRepository,
    ReviewRequestNotificationsRepository,
    TaskPullRequestsNotifier,
    TaskPullRequestsRepository,
  ],
})
export class GithubWorkerModule {}
