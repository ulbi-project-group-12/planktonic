// A ready pull request moves its task to review, once, on real Postgres (UL-326): whatever the
// order, the repeats and the timing of the deliveries, and never over a later decision of a person.
// Which event asks for a move is the unit test of `pull-request-rules.ts`.
import { TaskMovedEvent, TaskUpdatedEvent } from '@app/contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import type { ColumnCategory } from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import {
  connectRepository,
  createGithubProjects,
  useGithubDeliveries,
} from './support/github-deliveries.js';
import { authorization } from './support/http.js';
import { waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const github = useGithubDeliveries(stand);
const { store, run, deliver, overtaken, failOnceBeforeDone, transactions, published, lastApplied } =
  github;

let projectId: string;
let slug: string;
/** Created just now, so after a connection of `connectedLongAgo`. */
let NEW: { created_at: string };

/** WEB-1, WEB-2 and WEB-3 stand in To do; the default user is a member of the project. */
beforeEach(async () => {
  // The events are on time: a late delivery counts from GitHub's time (`LATE_MS`).
  github.startAt(Date.now() - 10_000);
  NEW = { created_at: github.second(0) };
  [projectId] = (await createGithubProjects(stand.prisma)) as [string];
  const { workspace } = await stand.prisma.project.update({
    where: { id: projectId },
    data: {
      boardColumns: { create: [...BASE_BOARD_COLUMNS] },
      members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
    },
    select: { workspace: true },
  });
  slug = workspace.slug;
  await stand.prisma.workspaceMember.create({
    data: { workspaceId: workspace.id, userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' },
  });
  const todo = await column('TODO');
  for (const number of [1, 2, 3]) {
    await stand.prisma.task.create({
      data: {
        projectId,
        number,
        title: `Task ${String(number)}`,
        authorId: DEFAULT_AUTHOR_ID,
        columnId: todo.id,
        position: `a${String(number)}`,
      },
    });
  }
  await connectRepository(stand.prisma, projectId);
});

const column = (category: ColumnCategory) =>
  stand.prisma.boardColumn.findFirstOrThrow({ where: { projectId, category } });

const task = (number = 1) =>
  stand.prisma.task.findUniqueOrThrow({
    where: { projectId_number: { projectId, number } },
    include: { column: true, events: { orderBy: { id: 'asc' } } },
  });

/** Puts a card where the test needs it, without an event. */
async function place(category: ColumnCategory, number = 1): Promise<void> {
  const { id } = await task(number);
  const { id: columnId } = await column(category);
  await stand.prisma.task.update({
    where: { id },
    data: { columnId, position: `b0${String(number)}` },
  });
}

/** A person who sees `seen` of the card, by default as it is, drags it to the end of a column. */
async function drag(category: ColumnCategory, number = 1, seen?: number): Promise<number> {
  const app = stand.apps[0]!;
  const version = seen ?? (await task(number)).version;
  const { id: toColumnId } = await column(category);
  const last = await stand.prisma.task.findFirst({
    where: { columnId: toColumnId },
    orderBy: { position: 'desc' },
  });
  const response = await fetch(
    `${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/tasks/WEB-${String(number)}/move`,
    {
      method: 'POST',
      headers: { authorization: await authorization(app), 'content-type': 'application/json' },
      body: JSON.stringify({ toColumnId, beforeId: last?.id ?? null, afterId: null, version }),
    },
  );
  return response.status;
}

/** A person moves the card to review and thinks better of it. */
async function takeBack(number = 1): Promise<void> {
  if ((await task(number)).column.category !== 'REVIEW') {
    expect(await drag('REVIEW', number)).toBe(200);
  }
  expect(await drag('IN_PROGRESS', number)).toBe(200);
}

/** Where the card is, and how many times GitHub has moved it. */
async function status(number = 1): Promise<[ColumnCategory, number]> {
  const { column: at, events } = await task(number);
  return [at.category, events.filter(({ actorType }) => actorType === 'GITHUB').length];
}

const titled = (title: string, pr: Record<string, unknown> = {}) => ({ pr: { title, ...pr } });
const WEB_1 = titled('WEB-1');
const CLOSED = { state: 'closed', merged: false };
const MERGED = { state: 'closed', merged: true };

/** Every pull request of these tests is younger than the connection then. */
const connectedLongAgo = () =>
  stand.prisma.projectRepo.updateMany({ data: { createdAt: new Date('2025-01-01T00:00:00Z') } });

describe('a ready pull request and its task on the stand (UL-326)', () => {
  it.each(['TODO', 'IN_PROGRESS'] as const)('moves a task from %s to Review', async (from) => {
    await place(from);
    const before = await task();
    const deliveryId = await store('opened', WEB_1);
    await expect(run(deliveryId)).resolves.toBe('DONE');
    const after = await task();
    const [review, { id: pullRequestId }] = [
      await column('REVIEW'),
      await stand.prisma.pullRequest.findFirstOrThrow(),
    ];
    expect(after).toMatchObject({ columnId: review.id, version: before.version + 1 });
    expect(after.events).toEqual([
      expect.objectContaining({
        actorType: 'GITHUB',
        actorId: null,
        kind: 'STATUS',
        before: { columnId: before.columnId, name: before.column.name, category: from },
        after: { columnId: review.id, name: 'Review', category: 'REVIEW' },
        deliveryId,
        pullRequestId,
      }),
    ]);
  });

  it.each(['REVIEW', 'DONE'] as const)('leaves a task in %s alone', async (category) => {
    await place(category);
    const before = await task();
    await deliver('opened', WEB_1);
    expect(await task()).toEqual(before);
    expect(published()).toEqual([]);
  });

  it('moves it when the pull request leaves the draft, and again after another draft', async () => {
    await deliver('opened', titled('WEB-1', { draft: true }));
    expect(await status()).toEqual(['TODO', 0]);
    await deliver('ready_for_review', { at: 2, ...WEB_1 });
    expect(await status()).toEqual(['REVIEW', 1]);
    await takeBack();
    await deliver('converted_to_draft', { at: 3, ...titled('WEB-1', { draft: true }) });
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
    await deliver('ready_for_review', { at: 4, ...WEB_1 });
    expect(await status()).toEqual(['REVIEW', 2]);
  });

  it('leaves alone a task the pull request only links', async () => {
    await deliver('opened', titled('Login', { body: 'See WEB-1' }));
    await deliver('opened', { number: 3, ...titled('Revert "WEB-1 Login"') });
    expect(await stand.prisma.taskPullRequest.count()).toBe(2);
    expect(await status()).toEqual(['TODO', 0]);
  });

  it('obeys the switch of the connection, and catches nothing up when it is on again', async () => {
    const rule = (prOpenedToReview: boolean) =>
      stand.prisma.projectRepo.updateMany({ data: { rules: { prOpenedToReview } } });
    await rule(false);
    await deliver('opened', WEB_1);
    expect(await status()).toEqual(['TODO', 0]);
    await rule(true);
    await deliver('synchronize', { at: 2, ...WEB_1 });
    expect(await status()).toEqual(['TODO', 0]);
  });

  it('stays where a person put it back, until the pull request is opened again', async () => {
    await deliver('opened', WEB_1);
    await takeBack();
    await deliver('synchronize', { at: 2, ...WEB_1 });
    await deliver('edited', { at: 3, ...titled('WEB-1 Login') });
    await deliver('closed', { at: 4, ...titled('WEB-1', CLOSED) });
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
    await deliver('reopened', { at: 5, ...WEB_1 });
    expect(await status()).toEqual(['REVIEW', 2]);
  });

  it('moves a task once its key is added to an open pull request', async () => {
    await deliver('opened', WEB_1);
    await takeBack();
    await deliver('edited', { at: 2, ...titled('WEB-1 WEB-2') });
    expect(await status(1)).toEqual(['IN_PROGRESS', 1]);
    expect(await status(2)).toEqual(['REVIEW', 1]);
    await deliver('edited', { at: 3, ...titled('No key') });
    expect(await status(2)).toEqual(['REVIEW', 1]);
  });

  it('moves every task of a pull request, each to the end of the column', async () => {
    await place('REVIEW', 3);
    const deliveryId = await store('opened', titled('WEB-1 WEB-2'));
    await run(deliveryId);
    const review = await stand.prisma.task.findMany({
      where: { column: { category: 'REVIEW' } },
      orderBy: { position: 'asc' },
    });
    expect(review.map(({ number }) => number)).toEqual([3, 1, 2]);
    expect(await stand.prisma.taskEvent.count({ where: { deliveryId } })).toBe(2);
  });

  it('moves a task again for another pull request of it', async () => {
    await deliver('opened', WEB_1);
    await deliver('opened', { number: 3, ...WEB_1 });
    expect(await status()).toEqual(['REVIEW', 1]);
    await takeBack();
    await deliver('opened', { number: 4, ...WEB_1 });
    expect(await status()).toEqual(['REVIEW', 2]);
  });

  it('goes to the first review column in the order of the board', async () => {
    const first = await stand.prisma.boardColumn.create({
      data: { projectId, name: 'First look', category: 'REVIEW', position: 'Zz' },
    });
    await deliver('opened', WEB_1);
    expect((await task()).columnId).toBe(first.id);
  });

  it('does the rest of the event in a project without a review column', async () => {
    await stand.prisma.boardColumn.delete({ where: { id: (await column('REVIEW')).id } });
    await expect(deliver('opened', WEB_1)).resolves.toBe('DONE');
    expect(lastApplied()?.moves).toEqual({ moved: [], noColumn: true });
    expect(await status()).toEqual(['TODO', 0]);
    expect(await stand.prisma.taskPullRequest.count()).toBe(1);
  });

  it('tells the readers of the project after the commit', async () => {
    await deliver('opened', titled('WEB-1 WEB-2'));
    const [one, two] = [await task(1), await task(2)];
    expect(published().map(({ event, committed }) => [event, committed])).toEqual([
      ['task:moved', 2],
      ['task:updated', 2],
      ['task:moved', 2],
      ['task:updated', 2],
    ]);
    expect(new Set(published().map((sent) => sent.projectId))).toEqual(new Set([projectId]));
    const [moved, updated] = published();
    expect(TaskMovedEvent.parse(moved!.payload)).toEqual({
      workspaceSlug: slug,
      projectKey: 'WEB',
      taskId: one.id,
      taskKey: 'WEB-1',
      columnId: one.columnId,
      position: one.position,
      version: one.version,
    });
    expect(TaskUpdatedEvent.parse(updated!.payload)).toMatchObject({
      task: { key: 'WEB-1', status: 'REVIEW' },
    });
    expect(published()[2]!.payload).toMatchObject({ taskId: two.id });
  });
});

describe('a pull request older than what is known of it (UL-326)', () => {
  it('leaves the task alone when an old pull request is first seen by a push', async () => {
    await deliver('synchronize', WEB_1);
    expect(await stand.prisma.taskPullRequest.count()).toBe(1);
    expect(await status()).toEqual(['TODO', 0]);
    // Its next key is a new one, though.
    await deliver('edited', { at: 2, ...titled('WEB-1 WEB-2') });
    expect(await status(1)).toEqual(['TODO', 0]);
    expect(await status(2)).toEqual(['REVIEW', 1]);
  });

  it('leaves it alone after a disconnect and a new connection', async () => {
    await deliver('opened', titled('WEB-1', NEW));
    await takeBack();
    await stand.prisma.projectRepo.deleteMany();
    // The history outlives the record of the pull request.
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
    expect((await task()).events[0]).toMatchObject({ actorType: 'GITHUB', pullRequestId: null });
    await connectRepository(stand.prisma, projectId);
    await deliver('synchronize', { at: 2, ...titled('WEB-1', NEW) });
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
  });

  it('moves it once when a push overtakes the opening of a new pull request', async () => {
    await connectedLongAgo();
    await deliver('synchronize', { at: 2, ...titled('WEB-1', NEW) });
    expect(await status()).toEqual(['REVIEW', 1]);
    await takeBack();
    await deliver('opened', { at: 1, ...titled('WEB-1', NEW) });
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
  });

  it('does not pull the task when the opening was lost and a person decided since', async () => {
    await connectedLongAgo();
    await takeBack();
    await deliver('synchronize', titled('WEB-1', NEW));
    expect(await status()).toEqual(['IN_PROGRESS', 0]);
  });

  it('does not move a task to review when the merge came first', async () => {
    await connectedLongAgo();
    await deliver('closed', { at: 2, ...titled('WEB-1', { ...MERGED, ...NEW }) });
    await deliver('opened', { at: 1, ...titled('WEB-1', NEW) });
    expect(await status()).toEqual(['TODO', 0]);
  });

  it('moves nothing for a key that an older worker wrote without its link', async () => {
    await deliver('opened', titled('No key'));
    // What a worker from before the links does with an edit: the record alone.
    await stand.prisma.pullRequest.updateMany({
      data: { title: 'WEB-1', githubUpdatedAt: new Date(github.second(2)) },
    });
    await deliver('synchronize', { at: 3, ...WEB_1 });
    expect(await stand.prisma.taskPullRequest.count()).toBe(1);
    expect(await status()).toEqual(['TODO', 0]);
    // The record is current again.
    await deliver('edited', { at: 4, ...titled('WEB-1 WEB-2') });
    expect(await status(1)).toEqual(['TODO', 0]);
    expect(await status(2)).toEqual(['REVIEW', 1]);
  });
});

describe('a person and the repeats of a delivery (UL-326)', () => {
  it('does not move twice when the delivery is sent again', async () => {
    const id = await store('opened', WEB_1);
    await run(id);
    await takeBack();
    await expect(run(id)).resolves.toBe('SKIPPED');
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
  });

  it('only tells again what it did when an attempt failed after the commit', async () => {
    failOnceBeforeDone();
    const id = await store('opened', WEB_1);
    await expect(run(id)).rejects.toThrow('unreachable');
    await takeBack();
    // Newer than the retried event, so that is stale by now.
    await deliver('synchronize', { at: 2, ...WEB_1 });
    const sent = published().length;
    await expect(run(id, 2)).resolves.toBe('DONE');
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
    // Where the card is now, not where GitHub had put it.
    const { version, columnId } = await task();
    expect(published().slice(sent)).toEqual([
      expect.objectContaining({
        event: 'task:moved',
        payload: expect.objectContaining({ version, columnId }) as unknown,
      }),
      expect.objectContaining({ event: 'task:updated' }),
    ]);
  });

  it('does not move again when the retry finds the repository connected anew', async () => {
    failOnceBeforeDone();
    const id = await store('opened', WEB_1);
    await expect(run(id)).rejects.toThrow('unreachable');
    // Without an event of a person, so that only the mark of the delivery holds the task.
    await place('IN_PROGRESS');
    await stand.prisma.projectRepo.deleteMany();
    await connectRepository(stand.prisma, projectId);
    await expect(run(id, 2)).resolves.toBe('DONE');
    expect(await stand.prisma.pullRequest.count()).toBe(1);
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
  });

  it('tells of its move also when the repository is disconnected before the retry', async () => {
    failOnceBeforeDone();
    const id = await store('opened', WEB_1);
    await expect(run(id)).rejects.toThrow('unreachable');
    await stand.prisma.projectRepo.deleteMany();
    const sent = published().length;
    await expect(run(id, 2)).resolves.toBe('IGNORED');
    expect(published().slice(sent)).toHaveLength(2);
  });

  it('gives way to a person who took the task back while the delivery waited', async () => {
    const id = await store('opened', WEB_1);
    await takeBack();
    await expect(run(id)).resolves.toBe('DONE');
    expect(await status()).toEqual(['IN_PROGRESS', 0]);
  });

  it('gives way to a person also when GitHub sends a lost event again much later', async () => {
    github.startAt(Date.now() - 3_600_000);
    await takeBack();
    await deliver('opened', WEB_1);
    expect(await status()).toEqual(['IN_PROGRESS', 0]);
  });

  it(
    'gives way to a person whose step began before the delivery came and ended after it',
    async () => {
      await place('REVIEW');
      const { id: columnId } = await column('IN_PROGRESS');
      const { dragged, id } = await stand.prisma.$transaction(
        async (tx) => {
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid() AS pid FROM board_columns WHERE id = ${columnId}::uuid
            FOR NO KEY UPDATE`;
          const pending = drag('IN_PROGRESS');
          pending.catch(() => undefined);
          await waitFor(async () => {
            if ((await waitingOn(stand.prisma, holder!.pid)) === null) {
              throw new Error('The person does not wait for the column yet');
            }
          });
          return { dragged: pending, id: await store('opened', WEB_1) };
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );
      await expect(run(id)).resolves.toBe('DONE');
      await expect(dragged).resolves.toBe(200);
      expect(await status()).toEqual(['IN_PROGRESS', 0]);
    },
    caseTimeout(1),
  );

  it('still moves a task a person only started meanwhile', async () => {
    const id = await store('opened', WEB_1);
    expect(await drag('IN_PROGRESS')).toBe(200);
    await run(id);
    expect(await status()).toEqual(['REVIEW', 1]);
  });

  it('sees where a person puts the task while the delivery waits for it', async () => {
    const { id: taskId } = await task();
    const { id: columnId } = await column('DONE');
    const id = await store('opened', WEB_1);
    const result = await overtaken(
      (tx) =>
        tx.task.update({
          where: { id: taskId },
          data: { columnId, position: 'a0', version: { increment: 1 } },
        }),
      id,
    );
    expect(result).toBe('DONE');
    expect(await status()).toEqual(['DONE', 0]);
    expect((await task()).version).toBe(2);
  });

  it('holds the task before it waits for the column, as a move by a person does', async () => {
    const { id: taskId } = await task();
    const { id: columnId } = await column('REVIEW');
    const id = await store('opened', WEB_1);
    const result = await overtaken(
      (tx) => tx.$queryRaw`
        SELECT id FROM board_columns WHERE id = ${columnId}::uuid FOR NO KEY UPDATE`,
      id,
      async () => {
        const free = await stand.prisma.$queryRaw<unknown[]>`
          SELECT id FROM tasks WHERE id = ${taskId}::uuid FOR UPDATE SKIP LOCKED`;
        expect(free).toEqual([]);
      },
    );
    expect(result).toBe('DONE');
    expect(await status()).toEqual(['REVIEW', 1]);
  });

  it('loses no change when a person and GitHub move the task at once', async () => {
    const id = await store('opened', WEB_1);
    const [answer, result] = await Promise.all([drag('IN_PROGRESS', 1, 1), run(id)]);
    expect(result).toBe('DONE');
    // Either the person was first, or was told that the card has changed.
    expect([200, 409]).toContain(answer);
    const { version, events } = await task();
    expect(await status()).toEqual(['REVIEW', 1]);
    expect(events).toHaveLength(answer === 200 ? 2 : 1);
    expect(version).toBe(1 + events.length);
    // A deadlock would be retried and pass unseen.
    expect(transactions()).toBe(1);
  });

  it('cannot record two moves of one task by one delivery', async () => {
    const [one, two] = [await task(1), await task(2)];
    const event = (taskId: string, deliveryId: string | null) =>
      stand.prisma.taskEvent.create({
        data: { taskId, actorType: 'GITHUB', kind: 'STATUS', deliveryId },
      });
    await event(one.id, 'delivery');
    await event(two.id, 'delivery');
    await expect(event(one.id, 'delivery')).rejects.toMatchObject({ code: 'P2002' });
    // Changes by people have no delivery.
    await event(one.id, null);
    await event(one.id, null);
  });
});
