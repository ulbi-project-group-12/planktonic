import type { TaskEventResponse } from '@app/contracts';

/** One edit in the history: everything one actor changed in one save, as in a Jira changelog. */
export interface TaskEventGroup {
  /** The id of the newest event of the group: stable across refetches, a fine React key. */
  id: string;
  actorType: TaskEventResponse['actorType'];
  actor: TaskEventResponse['actor'];
  deliveryId: string | null;
  createdAt: string;
  events: TaskEventResponse[];
}

/**
 * The events of one save share their author and their timestamp (the server writes them in one
 * transaction, and `now()` is the transaction's start), so neighbours with the same author, the
 * same GitHub delivery and the same time form one group. The input is newest first and so is the
 * output; a group cut by a page boundary joins up once the next page arrives.
 */
export function groupTaskEvents(events: readonly TaskEventResponse[]): TaskEventGroup[] {
  const groups: TaskEventGroup[] = [];
  for (const event of events) {
    const last = groups.at(-1);
    if (
      last?.actorType === event.actorType &&
      last.actor?.id === event.actor?.id &&
      last.deliveryId === event.deliveryId &&
      last.createdAt === event.createdAt
    ) {
      last.events.push(event);
    } else {
      groups.push({
        id: event.id,
        actorType: event.actorType,
        actor: event.actor,
        deliveryId: event.deliveryId,
        createdAt: event.createdAt,
        events: [event],
      });
    }
  }
  return groups;
}
