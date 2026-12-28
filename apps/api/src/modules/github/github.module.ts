import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { TasksModule } from '../tasks/tasks.module.js';
import { GithubConnectConnection } from './connect/github-connect.connection.js';
import { GithubConnectController } from './connect/github-connect.controller.js';
import { GithubConnectRepository } from './connect/github-connect.repository.js';
import { GithubConnectService } from './connect/github-connect.service.js';
import { GithubUserClient } from './connect/github-user.client.js';
import { GithubDeliveryRepository } from './github-delivery.repository.js';
import { GithubDeliveryService } from './github-delivery.service.js';
import { GithubAppService } from './github-app.service.js';
import { GithubWebhookController } from './github-webhook.controller.js';
import { ProjectReposController } from './project-repos.controller.js';
import { ProjectReposRepository } from './project-repos.repository.js';
import { ProjectReposService } from './project-repos.service.js';
import { ManualLinksRepository } from './pull-requests/manual-links.repository.js';
import { TaskPullRequestsController } from './pull-requests/task-pull-requests.controller.js';
import { TaskPullRequestsNotifier } from './pull-requests/task-pull-requests.notifier.js';
import { TaskPullRequestsRepository } from './pull-requests/task-pull-requests.repository.js';
import { TaskPullRequestsService } from './pull-requests/task-pull-requests.service.js';

/**
 * The GitHub integration (phase 10, architecture §8): the App client, the webhook entry point
 * and connecting a project (`connect/`). PR links build on `GithubAppService`.
 */
@Module({
  imports: [
    AccessModule,
    QueueModule.forFeature(QUEUES.githubWebhook),
    RateLimitModule,
    TasksModule,
  ],
  controllers: [
    GithubWebhookController,
    GithubConnectController,
    ProjectReposController,
    TaskPullRequestsController,
  ],
  providers: [
    GithubAppService,
    GithubConnectConnection,
    GithubConnectRepository,
    GithubConnectService,
    GithubDeliveryRepository,
    GithubDeliveryService,
    GithubUserClient,
    ManualLinksRepository,
    ProjectReposRepository,
    ProjectReposService,
    TaskPullRequestsNotifier,
    TaskPullRequestsRepository,
    TaskPullRequestsService,
  ],
  exports: [GithubAppService],
})
export class GithubModule {}
