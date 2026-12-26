// The links between pull requests and tasks on real Postgres (UL-325): they follow the newest text
// whatever the order, the repeats and the timing of the deliveries, and only reach tasks of the
// connected project. Which keys count is the unit test of `pr-task-links.ts`.
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PrLinkSource } from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import {
  connectRepository,
  createGithubProjects,
  useGithubDeliveries,
} from './support/github-deliveries.js';
import { waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { caseTimeout, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const { store, run, deliver, overtaken, failOnceBeforeDone, transactions, lastApplied } =
  useGithubDeliveries(stand);

let projects: string[];
/** The ids of WEB-1, WEB-2 and WEB-3, in that order; the ids themselves descend. */
let web: string[];

beforeEach(async () => {
  projects = await createGithubProjects(stand.prisma);
  web = await createTasks(projects[0]!);
  await createTasks(projects[1]!);
  await connectRepository(stand.prisma, projects[0]!);
});

/**
 * Tasks 1 to 3. A lower number has a higher id and is written first, so an unsorted read, by number
 * or as stored, does not happen to be in the order of the ids.
 */
async function createTasks(projectId: string): Promise<string[]> {
  const column = await stand.prisma.boardColumn.create({
    data: { projectId, name: 'To do', category: 'TODO', position: 'a0' },
  });
  const ids = [randomUUID(), randomUUID(), randomUUID()].sort().reverse();
  for (const [index, id] of ids.entries()) {
    await stand.prisma.task.create({
      data: {
        id,
        projectId,
        number: index + 1,
        title: `Task ${String(index + 1)}`,
        authorId: DEFAULT_AUTHOR_ID,
        columnId: column.id,
        position: `a${String(index)}`,
      },
    });
  }
  return ids;
}

const titled = (title: string) => ({ title });

/** The links as `number of the pull request: task`, with their source and whether they drive. */
async function links() {
  const rows = await stand.prisma.taskPullRequest.findMany({
    include: { task: { include: { project: true } }, pullRequest: true },
    orderBy: [{ pullRequest: { number: 'asc' } }, { task: { number: 'asc' } }],
  });
  return rows.map(({ task, pullRequest, source, drives }) => [
    `${String(pullRequest.number)}: ${task.project.key}-${String(task.number)}`,
    source,
    drives,
  ]);
}

const link = (key: string, source: PrLinkSource = 'TITLE', drives = true, number = 2) => [
  `${String(number)}: ${key}`,
  source,
  drives,
];

async function linkByHand(taskId: string): Promise<void> {
  const { id } = await stand.prisma.pullRequest.findFirstOrThrow();
  await stand.prisma.taskPullRequest.create({
    data: {
      taskId,
      pullRequestId: id,
      source: 'MANUAL',
      drives: false,
      manual: true,
      linkedById: DEFAULT_AUTHOR_ID,
    },
  });
}

describe('the links of a pull request on the stand (UL-325)', () => {
  it('links what the title, the branch and the description name', async () => {
    const head = { ref: 'fix/web-2-login', sha: 'a1', repo: { id: 186853002 } };
    await deliver('opened', { pr: { title: 'WEB-1 Login', head, body: 'See WEB-3' } });
    expect(await links()).toEqual([
      link('WEB-1'),
      link('WEB-2', 'BRANCH'),
      link('WEB-3', 'BODY', false),
    ]);
    await deliver('edited', { at: 2, pr: { title: 'Login', body: 'Closes WEB-3' } });
    expect(await links()).toEqual([link('WEB-3', 'BODY_CLOSES')]);
  });

  it('links nothing for a task that does not exist or of another project', async () => {
    // APP-2 exists, in a project this repository is not connected to.
    await deliver('opened', { pr: titled('WEB-99 APP-2 WEB-1') });
    expect(await links()).toEqual([link('WEB-1')]);
  });

  it('does not count keys without a task towards the limit', async () => {
    const { columnId } = await stand.prisma.task.findUniqueOrThrow({ where: { id: web[0]! } });
    await stand.prisma.task.create({
      data: {
        projectId: projects[0]!,
        number: 200,
        title: 'Task 200',
        authorId: DEFAULT_AUTHOR_ID,
        columnId,
        position: 'a5',
      },
    });
    const missing = Array.from({ length: 60 }, (_, index) => `WEB-${String(index + 10)}`);
    await deliver('opened', { pr: { body: `${missing.join(' ')} WEB-200` } });
    expect(await links()).toEqual([link('WEB-200', 'BODY', false)]);
    expect(lastApplied()?.links?.dropped).toBe(0);
  });

  it('looks up a bounded number of keys, a key in the title first', async () => {
    const missing = Array.from({ length: 1100 }, (_, index) => `WEB-${String(index + 10)}`);
    await deliver('opened', { pr: { title: 'WEB-3', body: `WEB-1 ${missing.join(' ')}` } });
    expect(await links()).toEqual([link('WEB-1', 'BODY', false), link('WEB-3')]);
    // 1102 keys, of which 1000 were looked up.
    expect(lastApplied()?.links?.dropped).toBe(102);
  });

  it.each([
    ['a revert', { title: 'Revert "WEB-1 Login"' }],
    ['a fork', { title: 'WEB-1', head: { ref: 'x', sha: 'a1', repo: null } }],
    ['a bot', { title: 'WEB-1', user: { id: 1, login: 'robot', type: 'Bot' } }],
  ])('links %s and never lets it drive', async (_, pr) => {
    await deliver('opened', { pr });
    expect(await links()).toEqual([link('WEB-1', 'TITLE', false)]);
  });

  it('moves the link when the title names another task, and leaves the tasks alone', async () => {
    const tasks = () => stand.prisma.task.findMany({ orderBy: { id: 'asc' } });
    const before = await tasks();
    await deliver('opened', { pr: titled('WEB-1') });
    await deliver('edited', { at: 2, pr: titled('WEB-2') });
    expect(await links()).toEqual([link('WEB-2')]);
    await deliver('edited', { at: 3, pr: titled('No key') });
    expect(await links()).toEqual([]);
    expect(await tasks()).toEqual(before);
    expect(await stand.prisma.taskEvent.count()).toBe(0);
  });

  it('says which tasks changed and which began to be driven', async () => {
    await deliver('opened', { pr: titled('WEB-1') });
    // The first event seen: the key can be older than the connection.
    expect(lastApplied()?.links).toMatchObject({
      driving: [web[0]],
      newlyDriving: [],
      changed: [web[0]],
    });
    await deliver('edited', { at: 2, pr: titled('WEB-1 WEB-2') });
    expect(lastApplied()?.links).toMatchObject({ newlyDriving: [web[1]], changed: [web[1]] });
    await deliver('synchronize', { at: 3, pr: titled('WEB-1 WEB-2') });
    expect(lastApplied()?.links).toMatchObject({ newlyDriving: [], changed: [] });
  });

  it('keeps a manual link, which drives only while the text names the task', async () => {
    await deliver('opened');
    await linkByHand(web[0]!);
    await deliver('edited', { at: 2, pr: titled('WEB-2') });
    expect(await links()).toEqual([link('WEB-1', 'MANUAL', false), link('WEB-2')]);
    await deliver('edited', { at: 3, pr: titled('WEB-1') });
    expect(await links()).toEqual([link('WEB-1')]);
    await deliver('edited', { at: 4, pr: titled('No key') });
    expect(await links()).toEqual([link('WEB-1', 'MANUAL', false)]);
    await expect(stand.prisma.taskPullRequest.findFirstOrThrow()).resolves.toMatchObject({
      manual: true,
      linkedById: DEFAULT_AUTHOR_ID,
    });
  });

  it('does not keep the description', async () => {
    await deliver('opened', { pr: { body: 'Closes WEB-1, a private text' } });
    expect(await links()).toEqual([link('WEB-1', 'BODY_CLOSES')]);
    const [record] = await stand.prisma.$queryRaw<{ row: string }[]>`
      SELECT to_jsonb(p)::text AS row FROM pull_requests p`;
    expect(record!.row).not.toContain('private text');
  });

  it('links on the first event seen, whatever it is', async () => {
    await deliver('synchronize', { pr: titled('WEB-1') });
    expect(await links()).toEqual([link('WEB-1')]);
  });

  it('leaves the links alone when an older event comes late', async () => {
    await deliver('edited', { at: 3, pr: titled('WEB-2') });
    await deliver('opened', { at: 1, pr: titled('WEB-1') });
    await deliver('edited', { at: 2, pr: titled('WEB-3') });
    expect(await links()).toEqual([link('WEB-2')]);
  });

  it('takes the edited text from the push that overtook the edit', async () => {
    await deliver('opened', { pr: titled('WEB-1') });
    await deliver('synchronize', { at: 3, pr: titled('WEB-2') });
    await deliver('edited', { at: 2, pr: titled('WEB-2') });
    expect(await links()).toEqual([link('WEB-2')]);
  });

  it('does a repeated delivery once', async () => {
    const id = await store('opened', { pr: titled('WEB-1') });
    await expect(run(id)).resolves.toBe('DONE');
    await expect(run(id)).resolves.toBe('SKIPPED');
    expect(await links()).toEqual([link('WEB-1')]);
  });

  it('does not link again when a retry comes after another event of the same second', async () => {
    failOnceBeforeDone();
    const first = await store('edited', { pr: titled('WEB-1') });
    await expect(run(first)).rejects.toThrow('unreachable');
    expect(await links()).toEqual([link('WEB-1')]);
    await deliver('edited', { pr: titled('WEB-2') });
    await expect(run(first, 2)).resolves.toBe('DONE');
    expect(await links()).toEqual([link('WEB-2')]);
  });

  it('ends with the newest text when two edits run at once', async () => {
    await deliver('opened');
    const ids = [
      await store('edited', { at: 3, pr: titled('WEB-2') }),
      await store('edited', { at: 2, pr: titled('WEB-1') }),
    ];
    await expect(Promise.all(ids.map((id) => run(id)))).resolves.toEqual(['DONE', 'DONE']);
    expect(await links()).toEqual([link('WEB-2')]);
  });

  it('links two pull requests that name the same tasks at once', async () => {
    const ids = [
      await store('opened', { number: 1, pr: titled('WEB-1 WEB-2') }),
      await store('opened', { number: 2, pr: titled('WEB-2 WEB-1') }),
    ];
    await expect(Promise.all(ids.map((id) => run(id)))).resolves.toEqual(['DONE', 'DONE']);
    expect(await links()).toEqual(
      [1, 2].flatMap((number) => ['WEB-1', 'WEB-2'].map((key) => link(key, 'TITLE', true, number))),
    );
    expect(transactions()).toBe(2);
  });

  it(
    'runs two events of one repository one after another, without a deadlock',
    async () => {
      await deliver('opened', { number: 1 });
      await deliver('opened', { number: 2 });
      const first = await store('edited', { at: 2, number: 1, pr: titled('WEB-1') });
      const second = await store('edited', { at: 2, number: 2, pr: titled('WEB-1') });
      const before = transactions();
      let other: Promise<unknown> | undefined;
      // Both records are held, so the first event stops with the connection's row locked. The second
      // must wait for that row: were the lock shared, both would hold it and then both write it.
      const result = await overtaken(
        (tx) => tx.$queryRaw`SELECT id FROM pull_requests FOR UPDATE`,
        first,
        async (firstPid) => {
          other = run(second);
          other.catch(() => undefined);
          await waitFor(async () => {
            if ((await waitingOn(stand.prisma, firstPid)) === null) {
              throw new Error('The second event does not wait for the first one yet');
            }
          });
        },
      );
      expect(result).toBe('DONE');
      await expect(other).resolves.toBe('DONE');
      // A deadlock would be retried and pass unseen.
      expect(transactions() - before).toBe(2);
    },
    caseTimeout(2),
  );

  it(
    'locks the tasks by id before it writes a link',
    async () => {
      const [high, , low] = web as [string, string, string];
      const id = await store('opened', { pr: titled('WEB-1 WEB-3') });
      // An edit of the task: writing a link alone would not wait for it.
      const result = await overtaken(
        (tx) => tx.task.update({ where: { id: low }, data: { version: { increment: 1 } } }),
        id,
        async () => {
          const free = await stand.prisma.$queryRaw<unknown[]>`
          SELECT id FROM tasks WHERE id = ${high}::uuid FOR UPDATE SKIP LOCKED`;
          expect(free).toHaveLength(1);
        },
      );
      expect(result).toBe('DONE');
      expect(await links()).toEqual([link('WEB-1'), link('WEB-3')]);
    },
    caseTimeout(2),
  );

  it('goes on without a task that is deleted while the event waits for it', async () => {
    await deliver('opened', { pr: titled('WEB-1') });
    const id = await store('edited', { at: 2, pr: titled('WEB-1 WEB-2 WEB-3') });
    const result = await overtaken(
      (tx) => tx.task.deleteMany({ where: { id: { in: [web[0]!, web[1]!] } } }),
      id,
    );
    expect(result).toBe('DONE');
    expect(await links()).toEqual([link('WEB-3')]);
  });

  it('loses its links with the task and with the connection', async () => {
    await deliver('opened', { pr: titled('WEB-1 WEB-2') });
    await stand.prisma.task.delete({ where: { id: web[0]! } });
    expect(await links()).toEqual([link('WEB-2')]);
    await stand.prisma.projectRepo.deleteMany();
    expect(await links()).toEqual([]);
  });
});
