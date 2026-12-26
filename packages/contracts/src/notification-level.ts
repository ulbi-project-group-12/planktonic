import { z } from 'zod';

/**
 * The notification level of a channel or of a project's channels for one user (UL-348, UL-349,
 * docs/notifications.md A4). It decides which channel notifications are made at all, not where
 * they are delivered; unread counters and mention badges do not depend on it.
 *
 * - `ALL`: mentions and thread digests (not a notification per message);
 * - `MENTIONS`: mentions only;
 * - `NONE`: nothing.
 */
export const NOTIFICATION_LEVELS = ['ALL', 'MENTIONS', 'NONE'] as const;

export const NotificationLevel = z.enum(NOTIFICATION_LEVELS);

export type NotificationLevel = z.infer<typeof NotificationLevel>;

/** The level when the user set neither the channel's nor the project's. */
export const DEFAULT_NOTIFICATION_LEVEL: NotificationLevel = 'ALL';

export const SetNotificationLevelRequestSchema = z
  .object({ level: NotificationLevel })
  .meta({ id: 'SetNotificationLevelRequest' });

export type SetNotificationLevelRequest = z.infer<typeof SetNotificationLevelRequestSchema>;

/**
 * Whose setting the level is: the channel's own, its project's, or nobody's (the default). The
 * level of a project is never `CHANNEL`.
 */
export const NotificationLevelSource = z.enum(['CHANNEL', 'PROJECT', 'DEFAULT']);

/** The level that applies now, and where it comes from. */
export const NotificationLevelResponseSchema = z
  .object({ level: NotificationLevel, source: NotificationLevelSource })
  .meta({ id: 'NotificationLevelResponse' });

export type NotificationLevelResponse = z.infer<typeof NotificationLevelResponseSchema>;
