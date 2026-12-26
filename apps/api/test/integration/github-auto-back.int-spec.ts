// A task goes back from Review when its only pull request is given up, on real Postgres (UL-328), and in
// no other case: not over a person, not while another pull request is open or merged, not out of Done.
// Which event asks for the move is the unit test of `pull-request-rules.ts`.
import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { CLOSED, MERGED, titled, useGithubBoard, WEB_1 } from './support/github-board.js';
import { connectRepository, useGithubDeliveries } from './support/github-deliveries.js';
import { useStand } from './support/stand.js';
import { caseTimeout } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const github = useGithubDeliveries(stand);
const { store, run, deliver, overtaken, failOnceBeforeDone } = github;
const { transactions, published, lastApplied } = github;
const { project, column, task, place, drag, status, connectedLongAgo } = useGithubBoard(
  stand,
  github,
);

const DRAFT = { draft: true };
const open = (number = 2, title = 'WEB-1', at = 1) =>
  deliver('opened', { number, at, ...titled(title) });
const storeClose = (number = 2, title = 'WEB-1', at = 2) =>
  store('closed', { number, at, ...titled(title, CLOSED) });
const close = async (...pr: Parameters<typeof storeClose>) => run(await storeClose(...pr));
const merge = (number = 2, title = 'WEB-1', at = 2) =>
  deliver('closed', {
    number,
    at,
    ...titled(title, { ...MERGED, merged_at: github.second(at) }),
  });
const setRules = (rules: Record<string, boolean>) =>
  stand.prisma.projectRepo.updateMany({ data: { rules } });

describe('the only pull request of a task is given up on the stand (UL-328)', () => {
  it('takes the task back to In progress, to the end of the column', async () => {
    await place('IN_PROGRESS', 3);
    await open();
    const before = await task();
    const sent = published().length;
    const deliveryId = await storeClose();
    await expect(run(deliveryId)).resolves.toBe('DONE');
    const [after, last, target] = [await task(), await task(3), await column('IN_PROGRESS')];
    const { id: pullRequestId } = await stand.prisma.pullRequest.findFirstOrThrow();
    expect(after).toMatchObject({ columnId: target.id, version: before.version + 1 });
    expect(after.position > last.position).toBe(true);
    expect(after.events).toHaveLength(2);
    expect(after.events[1]).toMatchObject({
      actorType: 'GITHUB',
      actorId: null,
      kind: 'STATUS',
      before: { columnId: before.columnId, name: 'Review', category: 'REVIEW' },
      after: { columnId: target.id, name: target.name, category: 'IN_PROGRESS' },
      deliveryId,
      pullRequestId,
    });
    expect(published().slice(sent)).toEqual([
      expect.objectContaining({ event: 'task:moved', committed: 2 }),
      expect.objectContaining({
        event: 'task:updated',
        payload: expect.objectContaining({
          task: expect.objectContaining({ status: 'IN_PROGRESS' }) as unknown,
        }) as unknown,
      }),
    ]);
  });

  it('puts it in Review again when the pull request is reopened', async () => {
    await open();
    await close();
    await deliver('reopened', { at: 3, ...WEB_1 });
    const { events } = await task();
    expect(events.map(({ actorType, after }) => [actorType, after])).toEqual([
      ['GITHUB', expect.objectContaining({ category: 'REVIEW' })],
      ['GITHUB', expect.objectContaining({ category: 'IN_PROGRESS' })],
      ['GITHUB', expect.objectContaining({ category: 'REVIEW' })],
    ]);
    expect(await status()).toEqual(['REVIEW', 3]);
  });

  it('does the same when it was closed as a draft', async () => {
    await open();
    await deliver('converted_to_draft', { at: 2, ...titled('WEB-1', DRAFT) });
    expect(await status()).toEqual(['REVIEW', 1]);
    await deliver('closed', { at: 3, ...titled('WEB-1', { ...CLOSED, ...DRAFT }) });
    expect(await status()).toEqual(['IN_PROGRESS', 2]);
  });

  it('waits for the last of two, whichever had moved the task', async () => {
    await open(2);
    await deliver('opened', { number: 3, ...titled('WEB-1', DRAFT) });
    await close(2);
    expect(await status()).toEqual(['REVIEW', 1]);
    await close(3);
    expect(await status()).toEqual(['IN_PROGRESS', 2]);
  });

  it('does not count a pull request that only links the task', async () => {
    const mention = (number: number, pr = {}) => ({
      number,
      ...titled('Login', { body: 'See WEB-1', ...pr }),
    });
    await open(2);
    await deliver('opened', mention(3));
    await deliver('closed', mention(4, MERGED));
    await close(2);
    expect(await status()).toEqual(['IN_PROGRESS', 2]);
  });

  it('judges each task by its own pull requests, and can finish one and return another', async () => {
    await open(2, 'WEB-1 WEB-2 WEB-3');
    await open(3, 'WEB-1');
    await open(4, 'WEB-3');
    await merge(3, 'WEB-1');
    await close(2, 'WEB-1 WEB-2 WEB-3');
    expect(await status(1)).toEqual(['DONE', 2]);
    expect(await status(2)).toEqual(['IN_PROGRESS', 2]);
    expect(await status(3)).toEqual(['REVIEW', 1]);
    expect(lastApplied()?.moves?.moved).toHaveLength(2);
  });

  it('goes to the first such column in the order of the board, whatever its name', async () => {
    await stand.prisma.boardColumn.update({
      where: { id: (await column('IN_PROGRESS')).id },
      data: { name: 'Doing' },
    });
    const first = await stand.prisma.boardColumn.create({
      data: { projectId: project().id, name: 'Next', category: 'IN_PROGRESS', position: 'Zz' },
    });
    await open();
    await close();
    expect((await task()).columnId).toBe(first.id);
  });

  it('does the rest of the event in a project without such a column', async () => {
    await stand.prisma.boardColumn.delete({ where: { id: (await column('IN_PROGRESS')).id } });
    await open();
    await expect(close()).resolves.toBe('DONE');
    expect(lastApplied()).toMatchObject({
      next: { state: 'CLOSED' },
      moves: { moved: [], noColumn: true },
    });
    expect(await status()).toEqual(['REVIEW', 1]);
  });
});

describe('never backwards otherwise (UL-328)', () => {
  it.each(['TODO', 'IN_PROGRESS', 'DONE'] as const)('leaves a task in %s alone', async (at) => {
    await open();
    await place(at);
    const before = await task();
    await close();
    expect(await task()).toEqual(before);
  });

  it('leaves a done task alone when its pull request is reverted', async () => {
    await open(2);
    await merge(2);
    const revert = 'Revert "WEB-1 Login"';
    await open(3, revert, 3);
    await merge(3, revert, 4);
    await open(4, revert, 5);
    await close(4, revert, 6);
    expect(await stand.prisma.taskPullRequest.count()).toBe(3);
    expect(await status()).toEqual(['DONE', 2]);
  });

  it('leaves the task in Review when another one was merged and the rule for that is off', async () => {
    await setRules({ prMergedToDone: false });
    await open(2);
    await open(3);
    await merge(2);
    await close(3);
    expect(await status()).toEqual(['REVIEW', 1]);
  });

  it('obeys the switch of the move to review, and catches nothing up when it is on again', async () => {
    await open();
    await setRules({ prOpenedToReview: false });
    await close();
    await setRules({ prOpenedToReview: true });
    await deliver('edited', { at: 3, ...titled('WEB-1 Login', CLOSED) });
    expect(await status()).toEqual(['REVIEW', 1]);
  });

  // The close carries the title without the key, whichever of the two arrives first.
  it.each([
    ['first', ['edited', 'closed']],
    ['last', ['closed', 'edited']],
  ])('leaves a task whose key was taken out in the same second, the edit %s', async (_, order) => {
    await open();
    for (const action of order) {
      await deliver(action, { at: 2, ...titled('No key', action === 'closed' ? CLOSED : {}) });
    }
    expect(await stand.prisma.pullRequest.findFirst()).toMatchObject({ state: 'CLOSED' });
    expect(await status()).toEqual(['REVIEW', 1]);
  });

  it('leaves the task when the pull requests that put it in Review went with a connection', async () => {
    await open(2);
    await stand.prisma.projectRepo.deleteMany();
    await connectRepository(stand.prisma, project().id);
    await connectedLongAgo();
    // The first one may still be open: we have no record of it any more.
    await open(3);
    await close(3);
    expect(await stand.prisma.pullRequest.count()).toBe(1);
    expect(await status()).toEqual(['REVIEW', 1]);
  });
});

describe('a close out of order (UL-328)', () => {
  it('does nothing when it comes after the reopening', async () => {
    await open();
    await deliver('reopened', { at: 3, ...WEB_1 });
    await close();
    expect(await status()).toEqual(['REVIEW', 1]);
  });

  it('moves once when an edit overtakes it', async () => {
    await open();
    await deliver('edited', { at: 3, ...titled('WEB-1', CLOSED) });
    expect(await status()).toEqual(['IN_PROGRESS', 2]);
    await place('REVIEW');
    await close();
    expect(await status()).toEqual(['REVIEW', 2]);
  });

  it.each([
    ['edited', 3, ['REVIEW', 1]],
    ['closed', 2, ['IN_PROGRESS', 2]],
  ] as const)(
    'counts a new key only if the pull request had it when closed: %s comes first',
    async (action, at, result) => {
      await open(2);
      await deliver('edited', { number: 2, at: 2, ...titled('No key') });
      await open(3, 'No key');
      await deliver(action, { number: 3, at, ...titled('WEB-1', CLOSED) });
      expect(await status()).toEqual(result);
      // Stale after the edit; the same second and no change after the close.
      await close(3, action === 'edited' ? 'No key' : 'WEB-1');
      expect(await status()).toEqual(result);
    },
  );

  it('does nothing when the pull request is first seen closed', async () => {
    await open(2);
    // Nothing drives the task now, but GitHub has moved it last.
    await deliver('edited', { number: 2, at: 2, ...titled('No key') });
    await close(3);
    await open(3);
    expect(await status()).toEqual(['REVIEW', 1]);
  });

  it('does not make up for a close an older worker wrote', async () => {
    await open();
    await stand.prisma.pullRequest.updateMany({
      data: { state: 'CLOSED', githubUpdatedAt: new Date(github.second(2)) },
    });
    await deliver('edited', { at: 3, ...titled('WEB-1', CLOSED) });
    expect(await status()).toEqual(['REVIEW', 1]);
  });

  it('does not move twice when the delivery is sent again', async () => {
    await open();
    const id = await storeClose();
    await run(id);
    await place('REVIEW');
    await expect(run(id)).resolves.toBe('SKIPPED');
    expect(await status()).toEqual(['REVIEW', 2]);
  });

  it('only tells again what it did when an attempt failed after the commit', async () => {
    await open();
    failOnceBeforeDone();
    const id = await storeClose();
    await expect(run(id)).rejects.toThrow('unreachable');
    await place('REVIEW');
    const sent = published().length;
    await expect(run(id, 2)).resolves.toBe('DONE');
    expect(await status()).toEqual(['REVIEW', 2]);
    expect(published().slice(sent)).toHaveLength(2);
  });
});

describe('a person and a close (UL-328)', () => {
  it('leaves a task a person had put in Review', async () => {
    expect(await drag('REVIEW')).toBe(200);
    await open();
    await close();
    expect(await status()).toEqual(['REVIEW', 0]);
  });

  it('leaves a task nobody is known to have moved', async () => {
    await place('REVIEW');
    await open();
    await close();
    expect(await status()).toEqual(['REVIEW', 0]);
  });

  it('leaves a task a person took out of Review and put back while the delivery waited', async () => {
    await open();
    const id = await storeClose();
    expect(await drag('IN_PROGRESS')).toBe(200);
    expect(await drag('REVIEW')).toBe(200);
    await expect(run(id)).resolves.toBe('DONE');
    expect(await status()).toEqual(['REVIEW', 1]);
  });

  it('leaves a task a person moved on while the delivery waited', async () => {
    await open();
    const id = await storeClose();
    expect(await drag('TODO')).toBe(200);
    await run(id);
    expect(await status()).toEqual(['TODO', 1]);
  });

  it.each([
    ['nobody has moved the task since', false, ['IN_PROGRESS', 2]],
    ['a person has decided since', true, ['REVIEW', 1]],
  ])('takes a lost close days later as one of now: %s', async (_, decided, result) => {
    github.startAt(Date.now() - 3 * 24 * 3_600_000);
    await open();
    if (decided) {
      expect(await drag('IN_PROGRESS')).toBe(200);
      expect(await drag('REVIEW')).toBe(200);
    }
    await close();
    expect(await status()).toEqual(result);
  });

  it('looks at the last step between columns, not at the last change', async () => {
    await open();
    await place('REVIEW', 3);
    // Within the column: no step.
    expect(await drag('REVIEW')).toBe(200);
    const { id: taskId, events } = await task();
    expect(events).toHaveLength(1);
    await stand.prisma.taskEvent.create({
      data: { taskId, actorType: 'USER', actorId: DEFAULT_AUTHOR_ID, kind: 'ASSIGNEE' },
    });
    await close();
    expect(await status()).toEqual(['IN_PROGRESS', 2]);
  });

  it('loses no change when a person and a close move the task at once', async () => {
    await open();
    const { version: seen } = await task();
    const id = await storeClose();
    const [answer, result] = await Promise.all([drag('DONE', 1, seen), run(id)]);
    expect(result).toBe('DONE');
    // Either the person was first and GitHub gave way, or the person was told of the change.
    expect([200, 409]).toContain(answer);
    expect(await status()).toEqual(answer === 200 ? ['DONE', 1] : ['IN_PROGRESS', 2]);
    const { version, events } = await task();
    expect(events).toHaveLength(2);
    expect(version).toBe(seen + 1);
    expect(transactions()).toBe(2);
  });
});

describe('closes at the same moment (UL-328)', () => {
  it(
    'takes the task back once, whichever is last',
    async () => {
      const rounds = 20;
      for (let round = 1; round <= rounds; round += 1) {
        const pair = [2 * round, 2 * round + 1];
        for (const number of pair) await open(number);
        expect(await status()).toEqual(['REVIEW', 2 * round - 1]);
        const ids = [await storeClose(pair[0]), await storeClose(pair[1])];
        expect(await Promise.all(ids.map((id) => run(id)))).toEqual(['DONE', 'DONE']);
        expect(await status()).toEqual(['IN_PROGRESS', 2 * round]);
      }
      // A deadlock would be retried and pass unseen.
      expect(transactions()).toBe(4 * rounds);
    },
    caseTimeout(2),
  );

  // The lock of the connection already keeps two events apart; this holds without it too.
  it.each([
    ['closed', 'CLOSED', ['IN_PROGRESS', 2]],
    ['merged', 'MERGED', ['DONE', 2]],
  ] as const)(
    'sees another one that is %s while it waits for the task',
    async (_, state, result) => {
      await open(2);
      await open(3);
      const { id: taskId } = await task();
      const id = await storeClose(2);
      const settled = await overtaken(async (tx) => {
        await tx.pullRequest.updateMany({ where: { number: 3 }, data: { state } });
        await tx.$queryRaw`SELECT id FROM tasks WHERE id = ${taskId}::uuid FOR UPDATE`;
      }, id);
      expect(settled).toBe('DONE');
      expect(await status()).toEqual(result);
    },
  );
});
