import { TASK_MOVED_EVENT, TASK_UPDATED_EVENT, WorkspaceSlug } from '@app/contracts';
import { Injectable, Logger } from '@nestjs/common';
import { RealtimePublisher } from '../../../core/realtime/realtime-publisher.js';
import { taskMovedPayload, taskUpdatedPayload } from '../../tasks/task-realtime-payloads.js';
import { NotificationEventsService } from '../../notifications/notification-events.service.js';
import {
  type GithubDelivery,
  GithubDeliveryIgnored,
  type GithubEventHandler,
  HandlesGithubEvent,
} from '../github-events.js';
import { AutomaticMovesRepository } from './automatic-moves.repository.js';
import {
  parsePullRequestPayload,
  requestedReviewersOf,
  reviewPendingOf,
  snapshotOf,
} from './pull-request-payload.js';
import { PullRequestMessageService } from './pull-request-message.service.js';
import { PullRequestsRepository } from './pull-requests.repository.js';
import { TaskPullRequestsNotifier } from './task-pull-requests.notifier.js';
import { withoutValues } from './without-values.js';

/**
 * Keeps the record of a pull request (UL-322), its links to tasks (UL-325) and the people asked for
 * a review (UL-323) current, moves the tasks (UL-326, UL-327, UL-328), tells who is asked for a
 * review (UL-346) and keeps its message current (UL-330, UL-331). The route has checked the
 * signature; the event is ours when its repository and its installation are those of one
 * connection. Safe to run again for one delivery: the same event leaves the same record, moves a
 * task once, tells the open boards again and leaves one notification and one message.
 *
 * Only ids, the number and the action are logged. Title, body and branch can be private.
 */
@Injectable()
@HandlesGithubEvent('pull_request')
export class PullRequestEventsHandler implements GithubEventHandler {
  private readonly logger = new Logger(PullRequestEventsHandler.name);

  constructor(
    private readonly pullRequests: PullRequestsRepository,
    private readonly moves: AutomaticMovesRepository,
    private readonly messages: PullRequestMessageService,
    private readonly realtime: RealtimePublisher,
    private readonly tasks: TaskPullRequestsNotifier,
    private readonly notifications: NotificationEventsService,
  ) {}

  async handle({ deliveryId, action, installationId, payload }: GithubDelivery): Promise<void> {
    const event = parsePullRequestPayload(payload);
    const { repository, pull_request: pr } = event;
    if (installationId === null) throw new GithubDeliveryIgnored('no installation');

    const reviewer = event.requested_reviewer?.id ?? null;
    const result = await withoutValues(() =>
      this.pullRequests.applyEvent({
        deliveryId,
        repoId: repository.id,
        installationId,
        repository: { fullName: repository.full_name, isPrivate: repository.private },
        number: pr.number,
        githubId: pr.id,
        action,
        snapshot: snapshotOf(event),
        createdAt: pr.created_at,
        mergedAt: pr.merged_at ?? null,
        body: pr.body ?? null,
        requestedReviewers: requestedReviewersOf(event),
        reviewPending: reviewPendingOf(event),
        unrequested: action === 'review_request_removed' ? reviewer : null,
        reviewRequest:
          action === 'review_requested' && reviewer !== null
            ? { reviewerId: reviewer, senderId: event.sender?.id ?? null }
            : null,
      }),
    );
    // First, and it never throws: the next attempt finds the notification written and is silent.
    if (result?.notified) await this.notifications.publishNew([result.notified]);
    // Before anything ends this attempt: an earlier one can have moved a task and failed after its
    // commit, whatever became of the connection since.
    await this.publishMoves(deliveryId);
    if (!result) {
      throw new GithubDeliveryIgnored(`repository ${String(repository.id)} is not connected`);
    }
    this.logger.debug(
      `GitHub delivery ${deliveryId}: pull request ${String(pr.number)} of repository ` +
        `${String(repository.id)}, ${String(action)}, ${result.applied ? 'applied' : 'unchanged'}, ` +
        `task links changed: ${String(result.links?.changed.length ?? 0)}, ` +
        `tasks moved: ${String(result.moves?.moved.length ?? 0)}, ` +
        `reviewer notified: ${String(result.notified !== null)}`,
    );
    if (result.moves?.noColumn) {
      this.logger.warn(
        `GitHub delivery ${deliveryId}: project ${result.projectId} has no column to move ` +
          'the tasks to',
      );
    }
    if (result.links && result.links.dropped > 0) {
      this.logger.warn(
        `GitHub delivery ${deliveryId}: pull request ${String(pr.number)} of repository ` +
          `${String(repository.id)} names too many tasks, ${String(result.links.dropped)} not linked`,
      );
    }
    // Also when the event was not applied: an earlier attempt may have stopped right before this.
    await this.messages.sync(result);
    // Last: a signal that fails does not hold back the message, and the retry sends it again.
    if (result.retryOf) {
      // Which links the earlier attempt took away is not known any more.
      await this.tasks.allChanged(result);
    } else if (result.applied) {
      await this.tasks.changed(result, [result.pullRequestId], result.links?.changed);
    }
  }

  /** Tells the open boards as a move by a person does (`TasksService.moveTask`). */
  private async publishMoves(deliveryId: string): Promise<void> {
    const tasks = await withoutValues(() => this.moves.findMovedTasks(deliveryId));
    for (const task of tasks) {
      const readers = { projectId: task.projectId };
      const slug = WorkspaceSlug.parse(task.project.workspace.slug);
      await this.realtime.publishToTaskReaders(
        readers,
        TASK_MOVED_EVENT,
        taskMovedPayload(slug, task),
      );
      await this.realtime.publishToTaskReaders(
        readers,
        TASK_UPDATED_EVENT,
        taskUpdatedPayload(slug, task),
      );
    }
  }
}
