// A task is done when the last open pull request that drives it is merged, on real Postgres (UL-327):
// one move whatever the order and the timing, and never over a later decision of a person. Which
// event asks for a move is the unit test of `pull-request-rules.ts`.
import { describe, expect, it } from 'vitest';
import { CLOSED, MERGED, titled, useGithubBoard } from './support/github-board.js';
import { connectRepository, useGithubDeliveries } from './support/github-deliveries.js';
import { useStand } from './support/stand.js';
import { caseTimeout } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const github = useGithubDeliveries(stand);
const { store, run, deliver, review, finish, overtaken, failOnceBeforeDone } = github;
const { transactions, published, lastApplied } = github;
const { project, column, task, place, drag, status } = useGithubBoard(stand, github);

const open = (number = 2, at = 1, title = 'WEB-1') =>
  deliver('opened', { number, at, ...titled(title) });
const close = (number = 2, at = 2) => deliver('closed', { number, at, ...titled('WEB-1', CLOSED) });
const merged = (at: number, title = 'WEB-1') =>
  titled(title, { ...MERGED, merged_at: github.second(at) });
const storeMerge = (number = 2, at = 2, title?: string) =>
  store('closed', { number, at, ...merged(at, title) });
const merge = async (...pr: Parameters<typeof storeMerge>) => run(await storeMerge(...pr));

describe('a merged pull request and its task on the stand (UL-327)', () => {
  it.each(['TODO', 'IN_PROGRESS', 'REVIEW'] as const)('finishes a task in %s', async (from) => {
    await place(from);
    await place('DONE', 3);
    const before = await task();
    const deliveryId = await storeMerge();
    await expect(run(deliveryId)).resolves.toBe('DONE');
    const [after, last, done] = [await task(), await task(3), await column('DONE')];
    const { id: pullRequestId } = await stand.prisma.pullRequest.findFirstOrThrow();
    expect(after).toMatchObject({ columnId: done.id, version: before.version + 1 });
    expect(after.position > last.position).toBe(true);
    expect(after.events).toEqual([
      expect.objectContaining({
        actorType: 'GITHUB',
        actorId: null,
        kind: 'STATUS',
        before: { columnId: before.columnId, name: before.column.name, category: from },
        after: { columnId: done.id, name: 'Done', category: 'DONE' },
        deliveryId,
        pullRequestId,
      }),
    ]);
    expect(published()).toEqual([
      expect.objectContaining({ event: 'task:moved', committed: 1 }),
      expect.objectContaining({
        event: 'task:updated',
        payload: expect.objectContaining({
          task: expect.objectContaining({ status: 'DONE' }) as unknown,
        }) as unknown,
      }),
    ]);
  });

  it('leaves alone a task a person has finished', async () => {
    expect(await drag('DONE')).toBe(200);
    const before = await task();
    await merge();
    expect(await task()).toEqual(before);
    expect(published()).toEqual([]);
  });

  it('waits for the second pull request', async () => {
    await open(2);
    await open(3);
    await merge(2);
    expect(await status()).toEqual(['REVIEW', 1]);
    await merge(3);
    expect(await status()).toEqual(['DONE', 2]);
  });

  it('waits for a draft too, until it is given up', async () => {
    await open(2);
    await open(3);
    await deliver('converted_to_draft', { number: 3, at: 2, ...titled('WEB-1', { draft: true }) });
    await merge(2);
    expect(await status()).toEqual(['REVIEW', 1]);
    await close(3, 3);
    expect(await status()).toEqual(['DONE', 2]);
  });

  it('does not wait for one that was given up before', async () => {
    await open(2);
    await open(3);
    await close(3);
    expect(await status()).toEqual(['REVIEW', 1]);
    await merge(2);
    expect(await status()).toEqual(['DONE', 2]);
  });

  it('does not finish a task whose pull requests are all given up', async () => {
    await open(2);
    await open(3);
    await close(2);
    await close(3);
    // Back to In progress instead (UL-328).
    expect(await status()).toEqual(['IN_PROGRESS', 2]);
  });

  it('takes no notice of a pull request that only links the task', async () => {
    const mention = { number: 3, ...titled('Login', { body: 'See WEB-1' }) };
    await deliver('opened', mention);
    await open(2);
    await merge(2);
    expect(await status()).toEqual(['DONE', 2]);

    await place('REVIEW');
    await deliver('closed', { ...mention, at: 2, pr: { ...mention.pr, ...MERGED } });
    expect(await status()).toEqual(['REVIEW', 2]);
  });

  it('does not count the merge of a pull request that only links the task', async () => {
    const mention = { number: 3, ...titled('Login', { body: 'See WEB-1' }) };
    await open(2);
    await deliver('closed', { ...mention, pr: { ...mention.pr, ...MERGED } });
    await close(2);
    expect(await status()).toEqual(['IN_PROGRESS', 2]);
  });

  it('judges each task of a pull request by its own pull requests', async () => {
    await open(2, 1, 'WEB-1 WEB-2');
    await open(3, 1, 'WEB-2');
    await merge(2, 2, 'WEB-1 WEB-2');
    expect(await status(1)).toEqual(['DONE', 2]);
    expect(await status(2)).toEqual(['REVIEW', 1]);
  });

  it('moves nothing when a key is added to a merged one or leaves the last open one', async () => {
    await open(2);
    await open(3);
    await merge(2);
    await deliver('edited', { number: 2, at: 3, ...merged(2, 'WEB-1 WEB-2') });
    expect(await stand.prisma.taskPullRequest.count()).toBe(3);
    expect(await status(2)).toEqual(['TODO', 0]);
    await deliver('edited', { number: 3, at: 3, ...titled('No key') });
    expect(await status(1)).toEqual(['REVIEW', 1]);
  });

  it('obeys its switch, and catches nothing up when it is on again', async () => {
    const rule = (prMergedToDone: boolean) =>
      stand.prisma.projectRepo.updateMany({ data: { rules: { prMergedToDone } } });
    await rule(false);
    await open(2);
    await merge(2);
    await rule(true);
    await deliver('edited', { at: 3, ...merged(2, 'WEB-1 Login') });
    expect(await status()).toEqual(['REVIEW', 1]);
    await merge(3);
    expect(await status()).toEqual(['DONE', 2]);
  });

  it('goes to the first done column in the order of the board, whatever its name', async () => {
    await stand.prisma.boardColumn.update({
      where: { id: (await column('DONE')).id },
      data: { name: 'Archive' },
    });
    const first = await stand.prisma.boardColumn.create({
      data: { projectId: project().id, name: 'Shipped', category: 'DONE', position: 'Zz' },
    });
    await merge();
    expect((await task()).columnId).toBe(first.id);
  });

  it('does the rest of the event in a project without a done column', async () => {
    await stand.prisma.boardColumn.delete({ where: { id: (await column('DONE')).id } });
    await expect(merge()).resolves.toBe('DONE');
    expect(lastApplied()).toMatchObject({
      next: { state: 'MERGED' },
      moves: { moved: [], noColumn: true },
    });
    expect(await status()).toEqual(['TODO', 0]);
  });

  it.each([{ repoId: 999 }, { installationId: 2 }])('ignores a merge of %j', async (other) => {
    await expect(deliver('closed', { ...other, ...merged(1) })).resolves.toBe('IGNORED');
    expect(await status()).toEqual(['TODO', 0]);
  });
});

describe('a merge out of order (UL-327)', () => {
  it('leaves alone the task of one merged before the connection, when it is edited', async () => {
    await stand.prisma.projectRepo.updateMany({
      data: { createdAt: new Date(Date.parse(github.second(1)) + 500) },
    });
    await deliver('edited', { at: 2, ...merged(1) });
    expect(await stand.prisma.taskPullRequest.count()).toBe(1);
    expect(await status()).toEqual(['TODO', 0]);
  });

  it('leaves alone the task of a connection made while the merge waited', async () => {
    const ids = [await store('opened', { number: 2, ...titled('WEB-1') }), await storeMerge(2)];
    // Its opening never came.
    ids.push(await storeMerge(3));
    await stand.prisma.projectRepo.deleteMany();
    await connectRepository(stand.prisma, project().id);
    for (const id of ids) await expect(run(id)).resolves.toBe('DONE');
    expect(await stand.prisma.taskPullRequest.count()).toBe(2);
    expect(await status()).toEqual(['TODO', 0]);
  });

  it('moves once when an edit overtakes the merge', async () => {
    await deliver('edited', { at: 3, ...merged(2) });
    expect(await status()).toEqual(['DONE', 1]);
    await place('IN_PROGRESS');
    await merge(2, 2);
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
  });

  it('does not finish a task whose key was added after the merge, though the edit came first', async () => {
    await open(2, 1, 'No key');
    await deliver('edited', { at: 3, ...merged(2) });
    expect(await stand.prisma.taskPullRequest.count()).toBe(1);
    await merge(2, 2, 'No key');
    expect(await status()).toEqual(['TODO', 0]);
  });

  it('moves once when the merge comes before the opening', async () => {
    await merge();
    expect(await status()).toEqual(['DONE', 1]);
    await place('IN_PROGRESS');
    await open();
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
  });

  it('does not make up for a merge an older worker wrote, but counts it', async () => {
    await open(2);
    await stand.prisma.pullRequest.updateMany({
      data: { state: 'MERGED', githubUpdatedAt: new Date(github.second(2)) },
    });
    await deliver('edited', { at: 3, ...merged(2) });
    expect(await status()).toEqual(['REVIEW', 1]);
    await open(3);
    await close(3);
    expect(await status()).toEqual(['DONE', 2]);
  });

  it('does not wait for a pull request that went with an earlier connection', async () => {
    await open(2);
    await open(3);
    await stand.prisma.projectRepo.deleteMany();
    await connectRepository(stand.prisma, project().id);
    // After the new connection.
    await merge(2, 30);
    expect(await status()).toEqual(['DONE', 2]);
  });
});

describe('a person and a merge (UL-327)', () => {
  /** A person takes the card out of Done, having put it there first if need be. */
  async function reopen(): Promise<void> {
    if ((await task()).column.category !== 'DONE') expect(await drag('DONE')).toBe(200);
    expect(await drag('IN_PROGRESS')).toBe(200);
  }

  it('finishes a task that was taken out of Done before the merge', async () => {
    await reopen();
    await merge(2, 30);
    expect(await status()).toEqual(['DONE', 1]);
  });

  it('gives way to a person who took it out between the merge and the arrival', async () => {
    await reopen();
    await merge(2, 2);
    expect(await status()).toEqual(['IN_PROGRESS', 0]);
  });

  it('gives way to a person who took it out of Done while the delivery waited', async () => {
    const id = await storeMerge();
    await reopen();
    await expect(run(id)).resolves.toBe('DONE');
    expect(await status()).toEqual(['IN_PROGRESS', 0]);
  });

  it('still finishes a task a person only moved to another column meanwhile', async () => {
    await open();
    const id = await storeMerge();
    expect(await drag('IN_PROGRESS')).toBe(200);
    await run(id);
    expect(await status()).toEqual(['DONE', 2]);
  });

  it('stays out of Done until another merge', async () => {
    await open(2);
    await merge(2);
    await reopen();
    await deliver('edited', { at: 3, ...merged(2, 'WEB-1 Login') });
    await finish('a1', 'success', { at: 4 });
    await review('approved', { at: 4 });
    expect(await status()).toEqual(['IN_PROGRESS', 2]);
    // The work goes on in another pull request, which is given up.
    await open(3, 5);
    expect(await status()).toEqual(['REVIEW', 3]);
    await close(3, 6);
    expect(await status()).toEqual(['REVIEW', 3]);
    await open(4, 7);
    // Later than the step of the person.
    await merge(4, 30);
    expect(await status()).toEqual(['DONE', 4]);
  });

  it('does not move twice when the delivery is sent again', async () => {
    const id = await storeMerge();
    await run(id);
    await place('IN_PROGRESS');
    await expect(run(id)).resolves.toBe('SKIPPED');
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
  });

  it('only tells again what it did when an attempt failed after the commit', async () => {
    failOnceBeforeDone();
    const id = await storeMerge();
    await expect(run(id)).rejects.toThrow('unreachable');
    await place('IN_PROGRESS');
    const sent = published().length;
    await expect(run(id, 2)).resolves.toBe('DONE');
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
    expect(published().slice(sent)).toHaveLength(2);
  });

  it('loses no change when a person and a merge move the task at once', async () => {
    await place('REVIEW');
    const id = await storeMerge();
    const [answer, result] = await Promise.all([drag('IN_PROGRESS', 1, 1), run(id)]);
    expect(result).toBe('DONE');
    // Either the person was first, or was told that the card has changed.
    expect([200, 409]).toContain(answer);
    const { version, events } = await task();
    expect(await status()).toEqual(['DONE', 1]);
    expect(events).toHaveLength(answer === 200 ? 2 : 1);
    expect(version).toBe(1 + events.length);
    expect(transactions()).toBe(1);
  });
});

describe('merges at the same moment (UL-327)', () => {
  it(
    'finishes the task once, whichever is first',
    async () => {
      const rounds = 20;
      for (let round = 1; round <= rounds; round += 1) {
        await place('REVIEW');
        const pair = [2 * round, 2 * round + 1];
        for (const number of pair) await open(number);
        const ids = [await storeMerge(pair[0]), await storeMerge(pair[1])];
        expect(await Promise.all(ids.map((id) => run(id)))).toEqual(['DONE', 'DONE']);
        expect(await status()).toEqual(['DONE', round]);
      }
      // A deadlock would be retried and pass unseen.
      expect(transactions()).toBe(4 * rounds);
    },
    caseTimeout(2),
  );

  it('waits for the third of three', async () => {
    for (const number of [2, 3, 4]) await open(number);
    const ids = [await storeMerge(2), await storeMerge(3)];
    await Promise.all(ids.map((id) => run(id)));
    expect(await status()).toEqual(['REVIEW', 1]);
    await merge(4);
    expect(await status()).toEqual(['DONE', 2]);
  });

  // The lock of the connection already keeps two events apart; this holds without it too.
  it('sees another merge that commits while it waits for the task', async () => {
    await open(2);
    await open(3);
    const { id: taskId } = await task();
    const result = await overtaken(
      async (tx) => {
        await tx.pullRequest.updateMany({ where: { number: 3 }, data: { state: 'MERGED' } });
        await tx.$queryRaw`SELECT id FROM tasks WHERE id = ${taskId}::uuid FOR UPDATE`;
      },
      await storeMerge(2),
    );
    expect(result).toBe('DONE');
    expect(await status()).toEqual(['DONE', 2]);
  });
});
