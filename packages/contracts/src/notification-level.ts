import { z } from 'zod';

/**
 * The notification level of a channel for one user (UL-348, docs/notifications.md A4). It decides
 * which channel notifications are made at all, not where they are delivered; unread counters and
 * mention badges do not depend on it.
 *
 * - `ALL`: mentions and thread digests (not a notification per message);
 * - `MENTIONS`: mentions only;
 * - `NONE`: nothing.
 */
export const NOTIFICATION_LEVELS = ['ALL', 'MENTIONS', 'NONE'] as const;

export const NotificationLevel = z.enum(NOTIFICATION_LEVELS);

export type NotificationLevel = z.infer<typeof NotificationLevel>;

/** The level of a channel the user never changed. */
export const DEFAULT_NOTIFICATION_LEVEL: NotificationLevel = 'ALL';

export const SetNotificationLevelRequestSchema = z
  .object({ level: NotificationLevel })
  .meta({ id: 'SetNotificationLevelRequest' });

export type SetNotificationLevelRequest = z.infer<typeof SetNotificationLevelRequestSchema>;

export const NotificationLevelResponseSchema = z
  .object({ level: NotificationLevel })
  .meta({ id: 'NotificationLevelResponse' });

export type NotificationLevelResponse = z.infer<typeof NotificationLevelResponseSchema>;
