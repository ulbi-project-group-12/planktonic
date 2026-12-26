import { Injectable, Logger } from '@nestjs/common';
import {
  type GithubDelivery,
  GithubDeliveryIgnored,
  type GithubEventHandler,
  HandlesGithubEvent,
} from '../github-events.js';
import { parsePullRequestPayload, snapshotOf } from './pull-request-payload.js';
import { PullRequestsRepository } from './pull-requests.repository.js';

/**
 * Keeps the record of a pull request current (UL-322). The route has checked the signature; the
 * event is ours when its repository and its installation are those of one connection. Safe to run
 * again for one delivery: the same event leaves the same record.
 *
 * Only ids, the number and the action are logged. Title, body and branch can be private.
 */
@Injectable()
@HandlesGithubEvent('pull_request')
export class PullRequestEventsHandler implements GithubEventHandler {
  private readonly logger = new Logger(PullRequestEventsHandler.name);

  constructor(private readonly pullRequests: PullRequestsRepository) {}

  async handle({ deliveryId, action, installationId, payload }: GithubDelivery): Promise<void> {
    const event = parsePullRequestPayload(payload);
    const snapshot = snapshotOf(event);
    const { repository, pull_request: pr } = event;
    if (installationId === null) throw new GithubDeliveryIgnored('no installation');

    const result = await this.withoutValues(() =>
      this.pullRequests.applyEvent({
        deliveryId,
        repoId: repository.id,
        installationId,
        number: pr.number,
        githubId: pr.id,
        action,
        snapshot,
      }),
    );
    if (!result) {
      throw new GithubDeliveryIgnored(`repository ${String(repository.id)} is not connected`);
    }
    // Also when nothing was applied: this can be a retry whose first attempt failed right here.
    await this.withoutValues(() =>
      this.pullRequests.refreshRepository(result.projectRepoId, {
        fullName: repository.full_name,
        isPrivate: repository.private,
        at: snapshot.githubUpdatedAt,
      }),
    );
    this.logger.debug(
      `GitHub delivery ${deliveryId}: pull request ${String(pr.number)} of repository ` +
        `${String(repository.id)}, ${String(action)}, ${result.applied ? 'applied' : 'unchanged'}`,
    );
  }

  /** Prisma's messages can print the values of a query, and this error is logged and stored. */
  private async withoutValues<T>(query: () => Promise<T>): Promise<T> {
    try {
      return await query();
    } catch (error) {
      const name = error instanceof Error ? error.name : typeof error;
      const code = (error as { code?: unknown } | null)?.code;
      // No `cause`: whoever prints this error would print that one's values with it.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(
        `Pull request event not saved: ${name}${typeof code === 'string' ? ` ${code}` : ''}`,
      );
    }
  }
}
