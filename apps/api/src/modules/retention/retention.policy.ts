/**
 * How many days a service row is kept (UL-910): the only place that decides it. The texts that name a
 * period are docs/architecture.md, docs/notifications.md, the api README and, for `clientRequestId` of
 * an AI request, packages/contracts/src/ai.ts. Counted from the end of
 * a session, from the moment a delivery was settled or an AI request finished, and from the creation
 * of a notification, read or not.
 *
 * A GitHub delivery needs at least 3 days: GitHub redelivers for that long, and the row is what tells
 * a repeat from a new event.
 *
 * `task_events` is not here on purpose: it is the history of a task, which people read, so nothing
 * deletes it. How long `audit_log` is kept is a decision of its own.
 */
export const RETENTION_DAYS = {
  notifications: 90,
  sessions: 30,
  ai_requests: 30,
  github_deliveries: 30,
} as const;

export type RetentionTable = keyof typeof RETENTION_DAYS;

export const RETENTION_TABLES = Object.keys(RETENTION_DAYS) as RetentionTable[];
