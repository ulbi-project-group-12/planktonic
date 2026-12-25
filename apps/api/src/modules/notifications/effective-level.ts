import {
  DEFAULT_NOTIFICATION_LEVEL,
  type NotificationLevel,
  type NotificationLevelResponse,
} from '@app/contracts';

/** The levels a user stored; `undefined` where they stored none. */
export interface StoredLevels {
  channel?: NotificationLevel;
  /** Always `undefined` for a DM and a group: they belong to no project. */
  project?: NotificationLevel;
}

/**
 * Which level applies and whose it is (UL-349, docs/notifications.md A4): the channel's own, else
 * its project's, else the default. The only place that knows the order. A stored `ALL` is a
 * setting like any other: on a channel it beats `NONE` of the project.
 */
export function effectiveLevel({ channel, project }: StoredLevels): NotificationLevelResponse {
  if (channel !== undefined) return { level: channel, source: 'CHANNEL' };
  if (project !== undefined) return { level: project, source: 'PROJECT' };
  return { level: DEFAULT_NOTIFICATION_LEVEL, source: 'DEFAULT' };
}
