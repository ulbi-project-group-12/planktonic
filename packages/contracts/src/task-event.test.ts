import { describe, expect, it } from 'vitest';
import {
  ListTaskEventsQuerySchema,
  ListTaskEventsResponseSchema,
  TASK_EVENTS_PAGE_LIMIT,
} from './task-event.js';

const event = {
  id: '42',
  kind: 'TITLE',
  actorType: 'USER',
  actor: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' },
  deliveryId: null,
  before: 'Old',
  after: 'New',
  createdAt: '2026-12-03T09:00:00.000Z',
} as const;

describe('task event contracts', () => {
  it('defaults the page size and keeps the cursor a string', () => {
    expect(ListTaskEventsQuerySchema.parse({})).toEqual({ limit: TASK_EVENTS_PAGE_LIMIT });
    expect(ListTaskEventsQuerySchema.parse({ beforeId: '9007199254740993', limit: '5' })).toEqual({
      beforeId: '9007199254740993',
      limit: 5,
    });
  });

  it('rejects a malformed or out-of-range cursor and an oversized page', () => {
    for (const beforeId of ['0', '-1', '1e3', ' 7', '9223372036854775808']) {
      expect(ListTaskEventsQuerySchema.safeParse({ beforeId }).success).toBe(false);
    }
    expect(
      ListTaskEventsQuerySchema.safeParse({ limit: String(TASK_EVENTS_PAGE_LIMIT + 1) }).success,
    ).toBe(false);
    expect(ListTaskEventsQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
  });

  it('accepts a user event and an event without a person', () => {
    const github = {
      ...event,
      id: '41',
      kind: 'STATUS',
      actorType: 'GITHUB',
      actor: null,
      deliveryId: '72d3162e-cc78-11e3-81ab-4c9367dc0958',
      before: 'In review',
      after: 'Done',
    } as const;
    expect(
      ListTaskEventsResponseSchema.parse({ events: [event, github], nextCursor: '41' }),
    ).toEqual({ events: [event, github], nextCursor: '41' });
  });

  it('accepts an unknown kind and a missing value', () => {
    expect(
      ListTaskEventsResponseSchema.safeParse({
        events: [{ ...event, kind: 'SOMETHING_NEW', before: null }],
        nextCursor: null,
      }).success,
    ).toBe(true);
  });

  it('takes a GitHub event with a pull request, with null and without the field', () => {
    const github = { ...event, actorType: 'GITHUB', actor: null } as const;
    const pullRequest = { number: 12, title: 'Login', url: 'https://github.com/acme/web/pull/12' };
    for (const sent of [{ ...github, pullRequest }, { ...github, pullRequest: null }, github]) {
      expect(ListTaskEventsResponseSchema.parse({ events: [sent], nextCursor: null })).toEqual({
        events: [sent],
        nextCursor: null,
      });
    }
  });

  it('refuses a pull request without a positive whole number or a title', () => {
    const pullRequest = { number: 12, title: 'Login', url: 'https://github.com/acme/web/pull/12' };
    for (const wrong of [{ number: 0 }, { number: 1.5 }, { title: undefined }]) {
      const sent = { ...event, pullRequest: { ...pullRequest, ...wrong } };
      expect(
        ListTaskEventsResponseSchema.safeParse({ events: [sent], nextCursor: null }).success,
      ).toBe(false);
    }
  });
});
