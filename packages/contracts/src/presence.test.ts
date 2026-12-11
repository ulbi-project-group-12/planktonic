import { describe, expect, it } from 'vitest';
import {
  PRESENCE_OFFLINE_GRACE_MS,
  PRESENCE_STATUSES,
  PresenceStatus,
  WorkspacePresenceResponseSchema,
} from './presence.js';
import { PRESENCE_CHANGED_EVENT, PresenceChangedEvent } from './realtime.js';

const userId = '00000000-0000-7000-8000-000000000002';

describe('PresenceStatus', () => {
  it('is online or offline', () => {
    expect(PRESENCE_STATUSES).toEqual(['online', 'offline']);
    expect(PresenceStatus.safeParse('away').success).toBe(false);
  });

  it('waits 10 s before offline', () => {
    expect(PRESENCE_OFFLINE_GRACE_MS).toBe(10_000);
  });
});

describe('PresenceChangedEvent', () => {
  it('is named presence:changed', () => {
    expect(PRESENCE_CHANGED_EVENT).toBe('presence:changed');
  });

  it('carries the user and the new status', () => {
    expect(PresenceChangedEvent.parse({ userId, status: 'online' })).toEqual({
      userId,
      status: 'online',
    });
  });

  it('rejects a user id that is not a uuid and an unknown status', () => {
    expect(PresenceChangedEvent.safeParse({ userId: 'u1', status: 'online' }).success).toBe(false);
    expect(PresenceChangedEvent.safeParse({ userId, status: 'idle' }).success).toBe(false);
  });
});

describe('WorkspacePresenceResponseSchema', () => {
  it('lists the ids of the online members', () => {
    expect(WorkspacePresenceResponseSchema.parse({ onlineUserIds: [userId] })).toEqual({
      onlineUserIds: [userId],
    });
    expect(WorkspacePresenceResponseSchema.parse({ onlineUserIds: [] })).toEqual({
      onlineUserIds: [],
    });
  });

  it('rejects ids that are not uuids', () => {
    expect(WorkspacePresenceResponseSchema.safeParse({ onlineUserIds: ['x'] }).success).toBe(false);
  });
});
