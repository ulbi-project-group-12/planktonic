import { Injectable } from '@nestjs/common';
import {
  type ListTaskEventsQuery,
  type ListTaskEventsResponse,
  ListTaskEventsResponseSchema,
  type TaskEventResponse,
} from '@app/contracts';
import { taskEventDisplayValue } from './task-event-display.js';
import { type TaskEventRow, TaskEventsRepository } from './task-events.repository.js';
import { TasksService } from './tasks.service.js';

function toResponse(event: TaskEventRow): TaskEventResponse {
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
  };
}

/** A task's history (UL-282): the `TaskEvent` rows the task writes, read page by page. */
@Injectable()
export class TaskEventsService {
  constructor(
    private readonly tasks: TasksService,
    private readonly repository: TaskEventsRepository,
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
    return ListTaskEventsResponseSchema.parse({
      events: page.map(toResponse),
      nextCursor: rows.length > limit && last ? last.id.toString() : null,
    });
  }
}
