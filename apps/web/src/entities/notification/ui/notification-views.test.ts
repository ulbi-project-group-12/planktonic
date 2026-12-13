import { describe, expect, it } from 'vitest';
import {
  fallbackNotificationView,
  notificationView,
  notificationViews,
} from './notification-views';

describe('notificationView (UL-341)', () => {
  it('maps a known type to its view', () => {
    expect(notificationView('mention')).toBe(notificationViews.mention);
  });

  it('falls back for an unknown type, including names an object inherits', () => {
    expect(notificationView('something_new')).toBe(fallbackNotificationView);
    expect(notificationView('toString')).toBe(fallbackNotificationView);
    expect(notificationView('constructor')).toBe(fallbackNotificationView);
  });
});
