// The pull request behind an automatic move in the history of a task (UL-329), on real Postgres: who
// is sent its number, title and address, and who only that GitHub moved the task.
import { ListTaskEventsResponseSchema } from '@app/contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { titled, useGithubBoard } from './support/github-board.js';
import { useGithubDeliveries } from './support/github-deliveries.js';
import { authorization } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const github = useGithubDeliveries(stand);
const { deliver } = github;
const board = useGithubBoard(stand, github);

// A connection starts at `CHANNEL` without a channel, so nobody sees the repository (ADR-0011).
beforeEach(async () => {
  await stand.prisma.projectRepo.updateMany({ data: { visibility: 'PROJECT' } });
});

const open = () => deliver('opened', titled('WEB-1 Login'));

/** The history of WEB-1 as the default user, a member of the project, or with `header` is sent it. */
async function history(header?: string) {
  const app = stand.apps[0]!;
  const response = await fetch(
    `${await app.getUrl()}/api/workspaces/${board.project().slug}/projects/WEB/tasks/WEB-1/events`,
    { headers: { authorization: header ?? (await authorization(app)) } },
  );
  expect(response.status).toBe(200);
  return ListTaskEventsResponseSchema.parse(await response.json()).events;
}

/** The move by GitHub, without the pull request. */
const MOVE = { actorType: 'GITHUB', actor: null, kind: 'STATUS', after: 'Review' };

/** The default user is sent the move with its pull request. */
async function expectShown() {
  await expect(history()).resolves.toMatchObject([
    { ...MOVE, pullRequest: { number: expect.any(Number) as number } },
  ]);
}

/** The repository is shown to the readers of a channel that nobody has joined. */
async function hideRepository() {
  const { id: projectId } = board.project();
  const { workspaceId } = await stand.prisma.project.findUniqueOrThrow({
    where: { id: projectId },
  });
  const { id: notifyChannelId } = await stand.prisma.channel.create({
    data: {
      workspaceId,
      projectId,
      type: 'PRIVATE',
      name: 'pull-requests',
      createdById: DEFAULT_AUTHOR_ID,
    },
  });
  await stand.prisma.projectRepo.updateMany({
    data: { visibility: 'CHANNEL', notifyChannelId },
  });
}

describe('the pull request in the history of a task (UL-329)', () => {
  it('is named to a member who sees the repository', async () => {
    await open();
    const { number, title, url } = await stand.prisma.pullRequest.findFirstOrThrow();
    await expect(history()).resolves.toMatchObject([
      { ...MOVE, pullRequest: { number, title, url } },
    ]);
  });

  it('is left out for a member outside the private channel, the move is not', async () => {
    await open();
    await hideRepository();
    await expect(history()).resolves.toMatchObject([{ ...MOVE, pullRequest: null }]);
  });

  it('is left out for a support session, whoever it acts as', async () => {
    await open();
    await expectShown();
    const header = await impersonate(stand, DEFAULT_AUTHOR_ID);
    await expect(history(header)).resolves.toMatchObject([{ ...MOVE, pullRequest: null }]);
  });

  it('is gone after the repository is disconnected, the move stays', async () => {
    await open();
    await expectShown();
    await stand.prisma.projectRepo.deleteMany();
    await expect(history()).resolves.toMatchObject([{ ...MOVE, pullRequest: null }]);
  });

  it('is never named in a change by a person', async () => {
    await open();
    expect(await board.drag('IN_PROGRESS')).toBe(200);
    const events = await history();
    expect(events.map(({ actorType, pullRequest }) => [actorType, pullRequest?.number])).toEqual([
      ['USER', undefined],
      ['GITHUB', expect.any(Number)],
    ]);
    expect(events[0]?.pullRequest).toBeNull();
  });
});
