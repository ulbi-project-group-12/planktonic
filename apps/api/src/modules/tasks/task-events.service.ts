import { Injectable } from '@nestjs/common';
import {
  type ListTaskEventsQuery,
  type ListTaskEventsResponse,
  ListTaskEventsResponseSchema,
  type TaskEventResponse,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { taskEventDisplayValue } from './task-event-display.js';
import { type TaskEventRow, TaskEventsRepository } from './task-events.repository.js';
import { TasksService } from './tasks.service.js';

/** The pull request of an automatic change: a person's row never shows one. */
function pullRequestOf(event: TaskEventRow): TaskEventRow['pullRequest'] {
  return event.actorType === 'GITHUB' ? event.pullRequest : null;
}

function toResponse(event: TaskEventRow, visibleRepos: ReadonlySet<string>): TaskEventResponse {
  const found = pullRequestOf(event);
  const pullRequest = found && visibleRepos.has(found.projectRepoId) ? found : null;
  return {
    id: event.id.toString(),
    kind: event.kind,
    actorType: event.actorType,
    // Only a person is shown as a person: a GitHub or system event never borrows a user's name.
    actor: event.actorType === 'USER' ? event.actor : null,
    // Not for readers of the task: they need not be among those who may see the repository, and one
    // delivery can move several tasks. The field stays for the installed apps.
    deliveryId: null,
    before: taskEventDisplayValue(event.before),
    after: taskEventDisplayValue(event.after),
    createdAt: event.createdAt.toISOString(),
    pullRequest: pullRequest && {
      number: pullRequest.number,
      title: pullRequest.title,
      url: pullRequest.url,
    },
  };
}

/** A task's history (UL-282): the `TaskEvent` rows the task writes, read page by page. */
@Injectable()
export class TaskEventsService {
  constructor(
    private readonly tasks: TasksService,
    private readonly repository: TaskEventsRepository,
    private readonly access: AccessService,
  ) {}

  /**
   * One page of the task's events, newest first. Access is the card's own: whoever may open the
   * task may read its history, and nobody else learns whether the task exists. One extra row is
   * read to tell whether an older page exists without a second query.
   */
  async listEvents(
    slug: string,
    key: string,
    taskKey: string,
    { beforeId, limit }: ListTaskEventsQuery,
    userId: string,
  ): Promise<ListTaskEventsResponse> {
    const { task } = await this.tasks.requireReadableTask(slug, key, taskKey, userId);
    const rows = await this.repository.listByTask(
      task.id,
      beforeId === undefined ? undefined : BigInt(beforeId),
      limit + 1,
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const visibleRepos = await this.visibleRepos(page, userId);
    return ListTaskEventsResponseSchema.parse({
      events: page.map((event) => toResponse(event, visibleRepos)),
      nextCursor: rows.length > limit && last ? last.id.toString() : null,
    });
  }

  /**
   * The repositories of the page's pull requests that the reader may see (ADR-0011): asked once
   * each, and after the read, so what was read before the right ended is not sent.
   */
  private async visibleRepos(
    page: readonly TaskEventRow[],
    userId: string,
  ): Promise<ReadonlySet<string>> {
    const repos = new Set(page.flatMap((event) => pullRequestOf(event)?.projectRepoId ?? []));
    const visible = new Set<string>();
    for (const repo of repos) {
      if (await this.access.canSeeRepo({ id: userId }, repo)) visible.add(repo);
    }
    return visible;
  }
}
