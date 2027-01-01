// UL-322: what the handler ignores, and that nothing private reaches a log line or an error.
// UL-326: what it tells the open boards. UL-330: when it asks for the message.
import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixtureBody } from '../../../../test/fixtures/github-webhooks/send.js';
import type { RealtimePublisher } from '../../../core/realtime/realtime-publisher.js';
import type { AutomaticMovesRepository } from './automatic-moves.repository.js';
import type {
  CommittedNotification,
  NotificationEventsService,
} from '../../notifications/notification-events.service.js';
import { type GithubDelivery, GithubDeliveryIgnored } from '../github-events.js';
import type { PullRequestMessageService } from './pull-request-message.service.js';
import { PullRequestEventsHandler } from './pull-request-events.handler.js';
import type { PullRequestsRepository } from './pull-requests.repository.js';
import type { TaskPullRequestsNotifier } from './task-pull-requests.notifier.js';

const TITLE = 'Update the README';
const BODY = 'This is a pretty simple change that we need to pull into master.';

const MOVED = {
  id: 'task-1',
  number: 7,
  title: 'Login',
  version: 3,
  position: 'a4',
  projectId: 'project-1',
  project: { key: 'WEB', workspace: { slug: 'acme' } },
  column: { id: 'review', name: 'Review', category: 'REVIEW' },
};

function setup(
  applied: boolean | null = true,
  dropped = 0,
  noColumn = false,
  retryOf: Date | null = null,
  notified: CommittedNotification | null = null,
) {
  const links = { driving: [], newlyDriving: [], changed: ['task'], dropped };
  const applyEvent = vi.fn(() =>
    Promise.resolve(
      applied === null
        ? null
        : {
            applied,
            projectRepoId: 'connection',
            projectId: 'project-1',
            pullRequestId: 'record',
            retryOf,
            beforeConnection: false,
            links,
            moves: { moved: ['task-1'], noColumn },
            notified,
          },
    ),
  );
  const repository = { applyEvent } as unknown as PullRequestsRepository;
  const findMovedTasks = vi.fn(() => Promise.resolve([MOVED]));
  const moves = { findMovedTasks } as unknown as AutomaticMovesRepository;
  const publish = vi.fn(() => Promise.resolve());
  const realtime = { publishToTaskReaders: publish } as unknown as RealtimePublisher;
  const sync = vi.fn(() => Promise.resolve());
  const messages = { sync } as unknown as PullRequestMessageService;
  const changed = vi.fn(() => Promise.resolve());
  const allChanged = vi.fn(() => Promise.resolve());
  const tasks = { changed, allChanged } as unknown as TaskPullRequestsNotifier;
  const publishNew = vi.fn(() => Promise.resolve());
  const notifications = { publishNew } as unknown as NotificationEventsService;
  return {
    handler: new PullRequestEventsHandler(
      repository,
      moves,
      messages,
      realtime,
      tasks,
      notifications,
    ),
    publishNew,
    changed,
    allChanged,
    applyEvent,
    findMovedTasks,
    publish,
    sync,
  };
}

function delivery(installationId: bigint | null = 1n): GithubDelivery {
  return {
    deliveryId: 'delivery-1',
    event: 'pull_request',
    action: 'opened',
    installationId,
    payload: JSON.parse(fixtureBody('pull-request-opened').toString('utf8')) as unknown,
    status: 'PENDING',
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PullRequestEventsHandler', () => {
  it('hands over the repository, its current name and the installation of the event', async () => {
    const { handler, applyEvent } = setup();
    await handler.handle(delivery());
    expect(applyEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        deliveryId: 'delivery-1',
        repoId: 186853002n,
        installationId: 1n,
        repository: { fullName: 'Codertocat/Hello-World', isPrivate: false },
        number: 2,
        createdAt: new Date('2019-05-15T15:20:33Z'),
        mergedAt: null,
        body: BODY,
        requestedReviewers: [{ githubUserId: 5346n, login: 'octocat' }],
        reviewPending: true,
        unrequested: null,
      }),
    );
  });

  it('names whose request is taken back only for that action', async () => {
    const { handler, applyEvent } = setup();
    const payload = JSON.parse(
      fixtureBody('pull-request-review-requested').toString('utf8'),
    ) as unknown;
    await handler.handle({ ...delivery(), action: 'review_requested', payload });
    expect(applyEvent).toHaveBeenLastCalledWith(expect.objectContaining({ unrequested: null }));
    await handler.handle({ ...delivery(), action: 'review_request_removed', payload });
    expect(applyEvent).toHaveBeenLastCalledWith(expect.objectContaining({ unrequested: 5346n }));
  });

  it('hands over who asks whom only for a request to a person (UL-346)', async () => {
    const { handler, applyEvent } = setup();
    const payload = JSON.parse(
      fixtureBody('pull-request-review-requested').toString('utf8'),
    ) as Record<string, unknown>;
    const asks = (reviewRequest: unknown) => {
      expect(applyEvent).toHaveBeenLastCalledWith(expect.objectContaining({ reviewRequest }));
    };
    const event = { ...delivery(), action: 'review_requested' };
    await handler.handle({ ...event, payload });
    asks({ reviewerId: 5346n, senderId: 21031067n });
    await handler.handle({ ...event, payload: { ...payload, sender: null } });
    asks({ reviewerId: 5346n, senderId: null });
    const team = { ...payload, requested_reviewer: undefined, requested_team: { id: 1 } };
    await handler.handle({ ...event, payload: team });
    asks(null);
    await handler.handle({ ...event, action: 'review_request_removed', payload });
    asks(null);
  });

  it('announces a new notification before anything that can end the attempt (UL-346)', async () => {
    const notified = { userId: 'rita', dedupeKey: 'review:record:sha' };
    const { handler, publishNew, findMovedTasks } = setup(true, 0, false, null, notified);
    findMovedTasks.mockRejectedValueOnce(new Error('unreachable'));
    await expect(handler.handle(delivery())).rejects.toThrow();
    expect(publishNew).toHaveBeenCalledExactlyOnceWith([notified]);

    const silent = setup();
    await silent.handler.handle(delivery());
    expect(silent.publishNew).not.toHaveBeenCalled();
  });

  it('hands over when the pull request was created, not when it changed', async () => {
    const { handler, applyEvent } = setup();
    const event = delivery();
    const { pull_request: pr } = event.payload as { pull_request: Record<string, unknown> };
    pr.created_at = '2019-05-01T00:00:00Z';
    await handler.handle(event);
    expect(applyEvent).toHaveBeenCalledWith(
      expect.objectContaining({ createdAt: new Date('2019-05-01T00:00:00Z') }),
    );
  });

  it('hands over when it was merged', async () => {
    const { handler, applyEvent } = setup();
    const payload = JSON.parse(
      fixtureBody('pull-request-closed-merged').toString('utf8'),
    ) as unknown;
    await handler.handle({ ...delivery(), action: 'closed', payload });
    expect(applyEvent).toHaveBeenCalledWith(
      expect.objectContaining({ mergedAt: new Date('2019-05-15T15:21:18Z') }),
    );
  });

  it('ignores an event without an installation or of a repository nobody connected', async () => {
    const { handler, applyEvent } = setup();
    await expect(handler.handle(delivery(null))).rejects.toBeInstanceOf(GithubDeliveryIgnored);
    expect(applyEvent).not.toHaveBeenCalled();
    await expect(setup(null).handler.handle(delivery())).rejects.toBeInstanceOf(
      GithubDeliveryIgnored,
    );
  });

  it.each([
    ['applied', true],
    ['not applied, as an earlier attempt may have stopped before it', false],
  ])('asks for the message when the event was %s', async (_, applied) => {
    const { handler, sync } = setup(applied);
    await handler.handle(delivery());
    expect(sync).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ projectRepoId: 'connection', pullRequestId: 'record' }),
    );
  });

  it('asks for no message of a repository nobody connected', async () => {
    const { handler, sync } = setup(null);
    await expect(handler.handle(delivery())).rejects.toBeInstanceOf(GithubDeliveryIgnored);
    expect(sync).not.toHaveBeenCalled();
  });

  it.each([
    ['applied', true, null, 1],
    ['older than the record', false, null, 0],
    ['of a repository nobody connected', null, null, 0],
  ])('tells the open tasks when the event is %s (UL-333)', async (_, applied, retryOf, times) => {
    const { handler, applyEvent, changed, allChanged } = setup(applied, 0, false, retryOf);
    await handler.handle(delivery()).catch((error: unknown) => {
      expect(error).toBeInstanceOf(GithubDeliveryIgnored);
    });
    expect(allChanged).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledTimes(times);
    if (times === 0) return;
    expect(changed).toHaveBeenCalledWith(
      expect.objectContaining({ projectRepoId: 'connection', projectId: 'project-1' }),
      ['record'],
      // The tasks it is not linked to any more are among them.
      ['task'],
    );
    expect(changed.mock.invocationCallOrder[0]).toBeGreaterThan(
      applyEvent.mock.invocationCallOrder[0]!,
    );
  });

  it('tells every open task of the project in a retry: which links it took away is not known', async () => {
    const { handler, changed, allChanged } = setup(false, 0, false, new Date());
    await handler.handle(delivery());
    expect(changed).not.toHaveBeenCalled();
    expect(allChanged).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ projectRepoId: 'connection', projectId: 'project-1' }),
    );
  });

  it('changes the message first, and fails when the open tasks could not be told', async () => {
    const { handler, changed, sync } = setup();
    changed.mockRejectedValueOnce(new Error('stopped'));
    await expect(handler.handle(delivery())).rejects.toThrow('stopped');
    expect(sync).toHaveBeenCalledOnce();
  });

  it('rethrows a database error without its text, which can quote the title', async () => {
    const { handler, applyEvent } = setup();
    const quoting = Object.assign(new TypeError(`Invalid data: { title: "${TITLE}" }`), {
      code: 'P2000',
    });
    applyEvent.mockRejectedValueOnce(quoting);
    const error = await handler.handle(delivery()).catch((thrown: unknown) => thrown as Error);
    expect(error).toMatchObject({ message: 'Pull request event not saved: TypeError P2000' });
    expect((error as Error).stack).not.toContain(TITLE);
    expect((error as Error).cause).toBeUndefined();
  });

  it('logs ids, the number and the action only', async () => {
    const lines: string[] = [];
    for (const level of ['debug', 'warn'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((line: unknown) => {
        lines.push(String(line));
      });
    }
    await setup(true, 7, true).handler.handle(delivery());
    expect(lines).toEqual([
      'GitHub delivery delivery-1: pull request 2 of repository 186853002, opened, applied, ' +
        'task links changed: 1, tasks moved: 1, reviewer notified: false',
      'GitHub delivery delivery-1: project project-1 has no column to move the tasks to',
      'GitHub delivery delivery-1: pull request 2 of repository 186853002 names too many tasks, ' +
        '7 not linked',
    ]);
  });

  it.each([
    ['the event is applied', true],
    ['a retry finds it applied', false],
    ['the repository was disconnected since', null],
  ])('tells the open boards of the tasks the delivery moved when %s', async (_, applied) => {
    const { handler, applyEvent, findMovedTasks, publish } = setup(applied);
    await handler.handle(delivery()).catch((error: unknown) => {
      expect(error).toBeInstanceOf(GithubDeliveryIgnored);
    });
    expect(findMovedTasks).toHaveBeenCalledExactlyOnceWith('delivery-1');
    // After the commit.
    expect(findMovedTasks.mock.invocationCallOrder[0]).toBeGreaterThan(
      applyEvent.mock.invocationCallOrder[0]!,
    );
    const readers = { projectId: 'project-1' };
    expect(publish.mock.calls).toEqual([
      [
        readers,
        'task:moved',
        {
          workspaceSlug: 'acme',
          projectKey: 'WEB',
          taskId: 'task-1',
          taskKey: 'WEB-7',
          columnId: 'review',
          position: 'a4',
          version: 3,
        },
      ],
      [
        readers,
        'task:updated',
        {
          workspaceSlug: 'acme',
          task: { key: 'WEB-7', projectKey: 'WEB', title: 'Login', status: 'REVIEW' },
          version: 3,
        },
      ],
    ]);
  });
});
