import { describe, expect, it } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { TaskEventsRepository } from './task-events.repository.js';
import { TaskEventsService } from './task-events.service.js';
import type { TasksService } from './tasks.service.js';

describe('TaskEventsService', () => {
  it('shows that GitHub moved the task, and not by which delivery (UL-326)', async () => {
    const row = {
      id: 1n,
      kind: 'STATUS',
      actorType: 'GITHUB',
      actor: null,
      deliveryId: 'delivery-1',
      before: { name: 'To do' },
      after: { name: 'Review' },
      pullRequest: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
    };
    const tasks = { requireReadableTask: () => Promise.resolve({ task: { id: 'task' } }) };
    const repository = { listByTask: () => Promise.resolve([row]) };
    const service = new TaskEventsService(
      tasks as unknown as TasksService,
      repository as unknown as TaskEventsRepository,
      {} as AccessService,
    );
    const { events } = await service.listEvents('acme', 'WEB', 'WEB-1', { limit: 10 }, 'user');
    expect(events).toMatchObject([{ actorType: 'GITHUB', deliveryId: null, after: 'Review' }]);
    expect(JSON.stringify(events)).not.toContain('delivery-1');
  });

  const pullRequest = (number: number, projectRepoId: string) => ({
    number,
    title: `WEB-1 Title ${String(number)}`,
    url: `https://github.com/acme/web/pull/${String(number)}`,
    projectRepoId,
  });
  const moved = (id: number, pr: ReturnType<typeof pullRequest> | null, actorType = 'GITHUB') => ({
    id: BigInt(id),
    kind: 'STATUS',
    actorType,
    actor: null,
    before: { name: 'To do' },
    after: { name: 'Review' },
    createdAt: new Date('2026-01-01T00:00:00Z'),
    pullRequest: pr,
  });

  function listWith(rows: ReturnType<typeof moved>[], visible: (repo: string) => boolean) {
    const asked: [string, string][] = [];
    const access = {
      canSeeRepo: (user: { id: string }, repo: string) => {
        asked.push([user.id, repo]);
        return Promise.resolve(visible(repo));
      },
    };
    const service = new TaskEventsService(
      {
        requireReadableTask: () => Promise.resolve({ task: { id: 'task' } }),
      } as unknown as TasksService,
      { listByTask: () => Promise.resolve(rows) } as unknown as TaskEventsRepository,
      access as unknown as AccessService,
    );
    return { asked, list: () => service.listEvents('acme', 'WEB', 'WEB-1', { limit: 3 }, 'user') };
  }

  it('asks once per repository on the page and takes out what the reader may not see', async () => {
    const rows = [
      moved(5, pullRequest(12, 'seen')),
      moved(4, pullRequest(13, 'seen')),
      moved(3, pullRequest(7, 'hidden')),
      // Not on the page: only read to know that there is an older one.
      moved(2, pullRequest(1, 'next-page')),
    ];
    const { asked, list } = listWith(rows, (repo) => repo === 'seen');
    const { events } = await list();
    expect(events.map((event) => event.pullRequest)).toEqual([
      { number: 12, title: 'WEB-1 Title 12', url: 'https://github.com/acme/web/pull/12' },
      { number: 13, title: 'WEB-1 Title 13', url: 'https://github.com/acme/web/pull/13' },
      null,
    ]);
    expect(events[2]).toMatchObject({ actorType: 'GITHUB', after: 'Review' });
    expect(asked).toEqual([
      ['user', 'seen'],
      ['user', 'hidden'],
    ]);
  });

  it('gives no pull request to an event of a person, and asks nothing without one', async () => {
    const rows = [moved(2, pullRequest(12, 'seen'), 'USER'), moved(1, null)];
    const { asked, list } = listWith(rows, () => true);
    const { events } = await list();
    expect(events.map((event) => event.pullRequest)).toEqual([null, null]);
    expect(asked).toEqual([]);
  });
});
