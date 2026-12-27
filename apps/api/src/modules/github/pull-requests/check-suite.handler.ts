import { Injectable, Logger } from '@nestjs/common';
import {
  type GithubDelivery,
  GithubDeliveryIgnored,
  type GithubEventHandler,
  HandlesGithubEvent,
} from '../github-events.js';
import { PullRequestMessageService } from './pull-request-message.service.js';
import { finishedSuiteOf, parseCheckSuitePayload } from './pull-request-payload.js';
import {
  MAX_PULL_REQUESTS_PER_SUITE,
  PullRequestStatusRepository,
} from './pull-request-status.repository.js';
import { TaskPullRequestsNotifier } from './task-pull-requests.notifier.js';
import { withoutValues } from './without-values.js';

/**
 * Keeps the results of the checks (UL-323), a check suite that has finished, and the messages about
 * the pull requests it belongs to current (UL-331). Whose event it is, is decided as for
 * `PullRequestEventsHandler`. A commit has many suites; a message changes only when their common
 * result does.
 */
@Injectable()
@HandlesGithubEvent('check_suite')
export class CheckSuiteHandler implements GithubEventHandler {
  private readonly logger = new Logger(CheckSuiteHandler.name);

  constructor(
    private readonly statuses: PullRequestStatusRepository,
    private readonly messages: PullRequestMessageService,
    private readonly tasks: TaskPullRequestsNotifier,
  ) {}

  async handle({ deliveryId, installationId, payload }: GithubDelivery): Promise<void> {
    const event = parseCheckSuitePayload(payload);
    const { repository, check_suite: suite } = event;
    if (installationId === null) throw new GithubDeliveryIgnored('no installation');
    const finished = finishedSuiteOf(event);
    if (!finished) return;

    const result = await withoutValues(() =>
      this.statuses.applyCheckSuite({
        deliveryId,
        repoId: repository.id,
        installationId,
        // A number of another repository's pull request would name a different one here.
        numbers: suite.pull_requests
          .filter(({ base }) => base.repo.id === repository.id)
          .slice(0, MAX_PULL_REQUESTS_PER_SUITE)
          .map(({ number }) => number),
        suite: finished,
      }),
    );
    if (!result) {
      throw new GithubDeliveryIgnored(`repository ${String(repository.id)} is not connected`);
    }
    this.logger.debug(
      `GitHub delivery ${deliveryId}: check suite ${String(suite.id)} of repository ` +
        `${String(repository.id)}, ${String(result.pullRequestIds.length)} pull requests`,
    );
    for (const pullRequestId of result.pullRequestIds) {
      await this.messages.sync({ ...result, pullRequestId });
    }
    // Last: a signal that fails does not hold back the message, and the retry sends it again.
    await this.tasks.changed(result, result.changedIds);
  }
}
