import { expect, it } from 'vitest';
import { messageLink, standupDayLink, taskLink } from './notification-links.js';

const ORIGIN = 'https://app.example';

// The addresses of apps/web/src/shared/config/routes.ts, as text: a change there is one here.
it('links to the message, in its channel or in its thread', () => {
  const at = { slug: 'team', channelId: 'c1', messageId: 'm1' };
  expect(messageLink(ORIGIN, { ...at, threadId: null })).toBe(
    'https://app.example/workspaces/team/channels/c1?message=m1',
  );
  expect(messageLink(ORIGIN, { ...at, threadId: 'r1' })).toBe(
    'https://app.example/workspaces/team/channels/c1?message=m1&thread=r1',
  );
});

it('links to the card of a task and to a standup day', () => {
  expect(taskLink(ORIGIN, { slug: 'team', projectKey: 'WEB', taskKey: 'WEB-7' })).toBe(
    'https://app.example/workspaces/team/projects/WEB/tasks/WEB-7',
  );
  expect(standupDayLink(ORIGIN, { slug: 'team', projectKey: 'WEB', localDate: '2026-12-31' })).toBe(
    'https://app.example/workspaces/team/projects/WEB/standups/2026-12-31',
  );
});
