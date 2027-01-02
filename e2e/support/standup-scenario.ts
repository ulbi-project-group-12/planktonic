import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect } from '@playwright/test';
import { resetCreateQuota } from './rate-limits.js';
import { seedUsers } from './seed-users.js';

/**
 * What the standup scenarios (UL-374, UL-738) share: a workspace of the test's own with a project
 * of two, so no standup is ever configured in the seed project. UL-739 takes the same stand for a
 * second person nobody else writes to.
 */

export const STANDUP_PROJECT_KEY = 'WEB';

/** Signs in through the api: an authorized client for the preparation. */
export async function clientOf(
  request: APIRequestContext,
  user: { email: string; password: string },
) {
  const login = await request.post('/api/auth/login', {
    data: { email: user.email, password: user.password },
  });
  expect(login.status(), await login.text()).toBe(200);
  const { accessToken } = (await login.json()) as { accessToken: string };
  const headers = { Authorization: `Bearer ${accessToken}` };
  const send = async <T>(method: 'GET' | 'POST' | 'PUT', path: string, data?: unknown) => {
    const response = await request.fetch(`/api${path}`, { method, headers, data });
    expect(response.ok(), `${method} ${path}: ${await response.text()}`).toBe(true);
    return (await response.json()) as T;
  };
  return { send, headers };
}

/**
 * A new workspace of the seeded owner, the colleague in it, and a project of the two with a public
 * channel. `path` is the project's, the same under `/api` and in the browser. Call `switchOff` when
 * done: a standup left on would post every day for as long as the stand lives.
 */
export async function createStandupProject(
  request: APIRequestContext,
  colleague: { email: string; password: string },
) {
  const slug = `std-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const path = `/workspaces/${slug}/projects/${STANDUP_PROJECT_KEY}`;
  const channelName = 'daily';
  const owner = await clientOf(request, seedUsers.owner);
  const joining = await clientOf(request, colleague);

  await resetCreateQuota();
  await owner.send('POST', '/workspaces', { name: `Standup ${slug}`, slug });
  const { token } = await owner.send<{ token: string }>('POST', `/workspaces/${slug}/invites`, {
    role: 'MEMBER',
  });
  await joining.send('POST', '/invites/accept', { token });
  const { id: userId } = await joining.send<{ id: string }>('GET', '/auth/me');
  await owner.send('POST', `/workspaces/${slug}/projects`, {
    name: 'Website',
    key: STANDUP_PROJECT_KEY,
  });
  await owner.send('POST', `${path}/members`, { userId });
  const createChannel = async (name: string) => {
    const { id } = await owner.send<{ id: string }>('POST', `${path}/channels`, {
      type: 'PUBLIC',
      name,
    });
    return id;
  };
  const channelId = await createChannel(channelName);

  const save = (enabled: boolean, question: string) =>
    owner.send('PUT', `${path}/standup`, {
      channelId,
      questions: [{ text: question }],
      localTime: '09:00',
      days: [1, 2, 3, 4, 5, 6, 7],
      tz: 'UTC',
      enabled,
    });
  /** The date of the newest standup day, in the standup's own time zone. */
  const latestDate = async () => {
    const { runs } = await owner.send<{ runs: { localDate: string }[] }>(
      'GET',
      `${path}/standup/runs`,
    );
    const [newest] = runs;
    if (!newest) throw new Error('The project has no standup day');
    return newest.localDate;
  };

  return {
    slug,
    path,
    channelId,
    channelName,
    createChannel,
    save,
    latestDate,
    switchOff: () => save(false, 'Switched off'),
  };
}
