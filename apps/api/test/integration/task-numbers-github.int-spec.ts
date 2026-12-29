// UL-412: a task GitHub finished counts as closed. Its history entry has no human author.
import { describe, expect, it } from 'vitest';
import { TaskNumbersRepository } from '../../src/modules/tasks/task-numbers.repository.js';
import { MERGED, titled, useGithubBoard } from './support/github-board.js';
import { useGithubDeliveries } from './support/github-deliveries.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const github = useGithubDeliveries(stand);
const { project, task } = useGithubBoard(stand, github);

describe('task numbers after a merged pull request (UL-412)', () => {
  it('count the task GitHub moved to Done', async () => {
    const merged = { ...MERGED, merged_at: github.second(2) };
    await expect(
      github.deliver('closed', { number: 2, at: 2, ...titled('WEB-1', merged) }),
    ).resolves.toBe('DONE');
    const finished = await task();
    expect(finished.events).toEqual([
      expect.objectContaining({ kind: 'STATUS', actorType: 'GITHUB', actorId: null }),
    ]);
    const closedAt = finished.events[0]!.createdAt;

    const { closed } = await stand.apps[0]!.get(TaskNumbersRepository).forProject(
      project().id,
      closedAt,
      new Date(closedAt.getTime() + 1),
    );
    expect(closed).toMatchObject({
      count: 1,
      tasks: [{ id: finished.id, key: 'WEB-1', closedAt }],
    });
  });
});
