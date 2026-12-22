import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NOTIFICATION_LEVEL,
  NOTIFICATION_LEVELS,
  NotificationLevelResponseSchema,
  SetNotificationLevelRequestSchema,
} from './notification-level.js';

describe('notification level contract (UL-348)', () => {
  it('accepts the three levels and defaults to all', () => {
    for (const level of NOTIFICATION_LEVELS) {
      expect(SetNotificationLevelRequestSchema.parse({ level })).toEqual({ level });
      expect(NotificationLevelResponseSchema.parse({ level })).toEqual({ level });
    }
    expect(DEFAULT_NOTIFICATION_LEVEL).toBe('ALL');
  });

  it('refuses another value, another case and a missing level', () => {
    for (const body of [{ level: 'MUTE' }, { level: 'all' }, { level: null }, {}]) {
      expect(SetNotificationLevelRequestSchema.safeParse(body).success).toBe(false);
    }
  });

  it('keeps no user id from the body', () => {
    expect(SetNotificationLevelRequestSchema.parse({ level: 'NONE', userId: 'x' })).toEqual({
      level: 'NONE',
    });
  });
});
