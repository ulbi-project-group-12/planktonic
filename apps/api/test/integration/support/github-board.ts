// A project with a board and three tasks for the specs of the automatic moves (UL-326, UL-327, UL-328):
// the deliveries move the cards, and a person does through the api.
import { beforeEach, expect } from 'vitest';
import { BASE_BOARD_COLUMNS } from '../../../src/core/prisma/base-board-columns.js';
import type { ColumnCategory } from '../../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../../src/modules/messages/default-author.js';
import {
  connectRepository,
  createGithubProjects,
  type useGithubDeliveries,
} from './github-deliveries.js';
import { authorization } from './http.js';
import type { Stand } from './stand.js';

export const titled = (title: string, pr: Record<string, unknown> = {}) => ({
  pr: { title, ...pr },
});
export const WEB_1 = titled('WEB-1');
export const CLOSED = { state: 'closed', merged: false };
export const MERGED = { state: 'closed', merged: true };

/**
 * Call it after `useGithubDeliveries`: before each test WEB-1, WEB-2 and WEB-3 stand in To do,
 * and the repository has been connected since 2025.
 */
export function useGithubBoard(stand: Stand, github: ReturnType<typeof useGithubDeliveries>) {
  let projectId: string;
  let slug: string;

  /** The default user is a member of the project. */
  beforeEach(async () => {
    // The events are on time: a late delivery counts from GitHub's time (`LATE_MS`).
    github.startAt(Date.now() - 10_000);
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
    await connectedLongAgo();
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

  /** Every event is then younger than the connection, and so is a pull request of `created`. */
  const connectedLongAgo = () =>
    stand.prisma.projectRepo.updateMany({ data: { createdAt: new Date('2025-01-01T00:00:00Z') } });

  return {
    project: () => ({ id: projectId, slug }),
    /** For a pull request created just now, so after the connection. */
    created: () => ({ created_at: github.second(0) }),
    column,
    task,
    place,
    drag,
    takeBack,
    status,
    connectedLongAgo,
  };
}
