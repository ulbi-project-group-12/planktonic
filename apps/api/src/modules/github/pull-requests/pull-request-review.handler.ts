import { Injectable, Logger } from '@nestjs/common';
import {
  type GithubDelivery,
  GithubDeliveryIgnored,
  type GithubEventHandler,
  HandlesGithubEvent,
} from '../github-events.js';
import { PullRequestMessageService } from './pull-request-message.service.js';
import { parseReviewPayload } from './pull-request-payload.js';
import { PullRequestStatusRepository } from './pull-request-status.repository.js';
import { TaskPullRequestsNotifier } from './task-pull-requests.notifier.js';
import { withoutValues } from './without-values.js';

/**
 * Keeps the reviewers' verdicts (UL-323), a review that was submitted or dismissed, and the message
 * about the pull request current (UL-331). Whose event it is, is decided as for
 * `PullRequestEventsHandler`. The text of a review is never read.
 */
@Injectable()
@HandlesGithubEvent('pull_request_review')
export class PullRequestReviewHandler implements GithubEventHandler {
  private readonly logger = new Logger(PullRequestReviewHandler.name);

  constructor(
    private readonly statuses: PullRequestStatusRepository,
    private readonly messages: PullRequestMessageService,
    private readonly tasks: TaskPullRequestsNotifier,
  ) {}

  async handle({ deliveryId, action, installationId, payload }: GithubDelivery): Promise<void> {
    const { repository, pull_request: pr, review } = parseReviewPayload(payload);
    if (installationId === null) throw new GithubDeliveryIgnored('no installation');
    const { user, submitted_at: submittedAt } = review;
    // An account that is gone cannot be told from another one, nor asked again.
    if (!user || !submittedAt) return;

    const result = await withoutValues(() =>
      this.statuses.applyReview({
        deliveryId,
        repoId: repository.id,
        installationId,
        number: pr.number,
        review: { id: review.id, userId: user.id, state: review.state, submittedAt },
      }),
    );
    if (!result) {
      throw new GithubDeliveryIgnored(`repository ${String(repository.id)} is not connected`);
    }
    this.logger.debug(
      `GitHub delivery ${deliveryId}: review of pull request ${String(pr.number)} of repository ` +
        `${String(repository.id)}, ${String(action)}, ` +
        (result.pullRequestIds.length > 0 ? 'applied' : 'no record'),
    );
    for (const pullRequestId of result.pullRequestIds) {
      await this.messages.sync({ ...result, pullRequestId });
    }
    // Last: a signal that fails does not hold back the message, and the retry sends it again.
    await this.tasks.changed(result, result.changedIds);
  }
}
