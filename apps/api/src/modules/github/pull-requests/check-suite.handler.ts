import { Injectable, Logger } from '@nestjs/common';
import {
  type GithubDelivery,
  GithubDeliveryIgnored,
  type GithubEventHandler,
  HandlesGithubEvent,
} from '../github-events.js';
import { parseCheckSuitePayload } from './pull-request-payload.js';
import {
  MAX_PULL_REQUESTS_PER_SUITE,
  PullRequestStatusRepository,
} from './pull-request-status.repository.js';
import { withoutValues } from './without-values.js';

/**
 * Keeps the results of the checks (UL-323): a check suite that has finished, for every pull request
 * it belongs to. Whose event it is, is decided as for `PullRequestEventsHandler`.
 */
@Injectable()
@HandlesGithubEvent('check_suite')
export class CheckSuiteHandler implements GithubEventHandler {
  private readonly logger = new Logger(CheckSuiteHandler.name);

  constructor(private readonly statuses: PullRequestStatusRepository) {}

  async handle({ deliveryId, installationId, payload }: GithubDelivery): Promise<void> {
    const { repository, check_suite: suite } = parseCheckSuitePayload(payload);
    if (installationId === null) throw new GithubDeliveryIgnored('no installation');
    const { conclusion } = suite;
    // GitHub's schema allows it; without a result there is nothing to keep.
    if (conclusion === null) return;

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
        suite: {
          id: suite.id,
          headSha: suite.head_sha,
          conclusion,
          updatedAt: suite.updated_at,
        },
      }),
    );
    if (!result) {
      throw new GithubDeliveryIgnored(`repository ${String(repository.id)} is not connected`);
    }
    this.logger.debug(
      `GitHub delivery ${deliveryId}: check suite ${String(suite.id)} of repository ` +
        `${String(repository.id)}, ${String(result.pullRequestIds.length)} pull requests`,
    );
  }
}
