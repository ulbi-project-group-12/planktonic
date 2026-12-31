// UL-327, UL-328: which of a pull request's tasks a move takes, by the other pull requests of each and by
// who moved it last. The locks, the guards in SQL and the races are in
// test/integration/github-auto-done.int-spec.ts and github-auto-back.int-spec.ts.
import { describe, expect, it, vi } from 'vitest';
import type { OutboxService } from '../../../core/outbox/outbox.service.js';
import type { Prisma, PrState } from '../../../generated/prisma/client.js';
import { moveTasks } from './automatic-moves.repository.js';
import { type AutomaticMove, isFinished, isGivenUp } from './pull-request-rules.js';

const add = vi.fn(() => Promise.resolve({ id: 'row' }));
const outbox = { add } as unknown as OutboxService;
const SOURCE = { projectId: 'project', pullRequestId: 'pull', deliveryId: 'delivery' };
const REVIEW = { id: 'review', name: 'Review', category: 'REVIEW' };
const DONE = { id: 'done', name: 'Done', category: 'DONE' };

const MOVE: AutomaticMove = {
  taskIds: ['a', 'b', 'c'],
  from: ['TODO', 'IN_PROGRESS', 'REVIEW'],
  to: 'DONE',
  since: new Date(0),
  onlyIf: isFinished,
};

/** The latest step of a task between columns. */
interface Step {
  actorType: 'USER' | 'GITHUB' | 'SYSTEM';
  pullRequestId: string | null;
}

function setup(
  driving: Record<string, PrState[]>,
  takenBack: string[] = [],
  target = [DONE],
  steps: Record<string, Step> = {},
) {
  const links = Object.entries(driving).flatMap(([taskId, states]) =>
    states.map((state) => ({ taskId, pullRequest: { state } })),
  );
  const readLinks = vi.fn(() => Promise.resolve(links));
  const tasks = MOVE.taskIds.map((id) => ({
    id,
    column: REVIEW,
    events: steps[id] ? [steps[id]] : [],
  }));
  const readTasks = vi.fn(() => Promise.resolve(tasks));
  const tx = {
    task: {
      findMany: readTasks,
      findFirst: () => Promise.resolve(null),
      updateMany: () => Promise.resolve({ count: 1 }),
    },
    taskEvent: {
      findMany: () => Promise.resolve(takenBack.map((taskId) => ({ taskId }))),
      create: () => Promise.resolve({}),
    },
    taskPullRequest: { findMany: readLinks },
    boardColumn: { findFirst: () => Promise.resolve(target[0] ?? null) },
    $queryRaw: () => Promise.resolve(target),
  } as unknown as Prisma.TransactionClient;
  return { tx, readLinks, readTasks };
}

describe('moveTasks with a condition on the pull requests of a task', () => {
  it('moves the tasks that meet it, each by its own pull requests that drive it', async () => {
    const { tx, readLinks } = setup({ a: ['MERGED', 'CLOSED'], b: ['MERGED', 'OPEN'] });
    // `c` has lost its link since.
    expect(await moveTasks(tx, outbox, SOURCE, MOVE)).toEqual({ moved: ['a'], noColumn: false });
    expect(readLinks).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ where: { taskId: { in: ['a', 'b', 'c'] }, drives: true } }),
    );
  });

  it('writes ai.index.task in the transaction for each task that moved, no other (UL-391)', async () => {
    add.mockClear();
    const { tx } = setup({ a: ['MERGED'], b: ['MERGED', 'OPEN'], c: ['MERGED'] });
    await moveTasks(tx, outbox, SOURCE, MOVE);
    expect(add.mock.calls).toEqual([
      [tx, 'ai.index.task', { taskId: 'a' }],
      [tx, 'ai.index.task', { taskId: 'c' }],
    ]);
  });

  it('leaves a finished task that a person has taken back', async () => {
    const { tx } = setup({ a: ['MERGED'], b: ['MERGED'] }, ['a']);
    expect((await moveTasks(tx, outbox, SOURCE, MOVE)).moved).toEqual(['b']);
  });

  it('misses the column only when a task would move', async () => {
    const waiting = setup({ a: ['MERGED', 'OPEN'] }, [], []);
    expect(await moveTasks(waiting.tx, outbox, SOURCE, MOVE)).toEqual({
      moved: [],
      noColumn: false,
    });
    const finished = setup({ a: ['MERGED'] }, [], []);
    expect(await moveTasks(finished.tx, outbox, SOURCE, MOVE)).toEqual({
      moved: [],
      noColumn: true,
    });
  });

  it('does not look at them without a condition', async () => {
    const { tx, readLinks } = setup({ a: ['OPEN'] });
    const { taskIds, from, to, since } = MOVE;
    const { moved } = await moveTasks(tx, outbox, SOURCE, { taskIds, from, to, since });
    expect(moved).toEqual(['a', 'b', 'c']);
    expect(readLinks).not.toHaveBeenCalled();
  });
});

describe('moveTasks for a move that undoes one (UL-328)', () => {
  const IN_PROGRESS = { id: 'progress', name: 'In progress', category: 'IN_PROGRESS' };
  const BACK: AutomaticMove = {
    taskIds: ['a', 'b', 'c'],
    from: ['REVIEW'],
    to: 'IN_PROGRESS',
    since: null,
    onlyIf: isGivenUp,
  };
  const GITHUB: Step = { actorType: 'GITHUB', pullRequestId: 'pull' };
  const given = (steps: Record<string, Step>, driving: Record<string, PrState[]> = {}) =>
    setup({ a: ['CLOSED'], b: ['CLOSED'], c: ['CLOSED'], ...driving }, [], [IN_PROGRESS], steps);

  it('takes the tasks GitHub has moved last, for this pull request or another', async () => {
    const { tx, readTasks } = given({
      a: GITHUB,
      // Whatever such an event may name one day.
      b: { actorType: 'USER', pullRequestId: 'pull' },
      c: { actorType: 'GITHUB', pullRequestId: 'another' },
    });
    expect(await moveTasks(tx, outbox, SOURCE, BACK)).toEqual({
      moved: ['a', 'c'],
      noColumn: false,
    });
    // The latest step, not the latest change of any kind.
    const events: unknown = expect.objectContaining({
      where: { kind: 'STATUS' },
      orderBy: { id: 'desc' },
      take: 1,
    });
    expect(readTasks).toHaveBeenLastCalledWith(
      expect.objectContaining({ select: { id: true, events } }),
    );
  });

  it('leaves a task that has no step, or one we cannot explain any more', async () => {
    const { tx } = given({
      b: { actorType: 'GITHUB', pullRequestId: null },
      c: { actorType: 'SYSTEM', pullRequestId: null },
    });
    expect((await moveTasks(tx, outbox, SOURCE, BACK)).moved).toEqual([]);
  });

  it('leaves a task with another pull request that is open or merged', async () => {
    const { tx } = given(
      { a: GITHUB, b: GITHUB, c: GITHUB },
      { a: ['CLOSED', 'OPEN'], b: ['CLOSED', 'MERGED'] },
    );
    expect((await moveTasks(tx, outbox, SOURCE, BACK)).moved).toEqual(['c']);
  });
});
