// UL-323: what the review and check suite handlers hand over and ignore, and that nothing private
// reaches a log line or an error. UL-331: when they ask for the message.
import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixtureBody } from '../../../../test/fixtures/github-webhooks/send.js';
import { type GithubDelivery, GithubDeliveryIgnored } from '../github-events.js';
import { CheckSuiteHandler } from './check-suite.handler.js';
import type { PullRequestMessageService } from './pull-request-message.service.js';
import { PullRequestReviewHandler } from './pull-request-review.handler.js';
import type { PullRequestStatusRepository } from './pull-request-status.repository.js';
import type { TaskPullRequestsNotifier } from './task-pull-requests.notifier.js';

const RECEIVED_AT = new Date('2026-12-26T10:00:00Z');
const SHA = 'ec26c3e57ca3a959ca5aad62de7213c562f8c821';

function setup(pullRequestIds: string[] | null = ['record'], changedIds = pullRequestIds) {
  const apply = vi.fn(() =>
    Promise.resolve(
      pullRequestIds && {
        projectRepoId: 'connection',
        projectId: 'project',
        pullRequestIds,
        changedIds,
        retryOf: RECEIVED_AT,
        beforeConnection: true,
      },
    ),
  );
  const sync = vi.fn(() => Promise.resolve());
  const messages = { sync } as unknown as PullRequestMessageService;
  const changed = vi.fn(() => Promise.resolve());
  const tasks = { changed } as unknown as TaskPullRequestsNotifier;
  const repository = {
    applyReview: apply,
    applyCheckSuite: apply,
  } as unknown as PullRequestStatusRepository;
  return {
    apply,
    sync,
    changed,
    handlers: {
      review: new PullRequestReviewHandler(repository, messages, tasks),
      suite: new CheckSuiteHandler(repository, messages, tasks),
    },
  };
}

const FIXTURES = { review: 'pull-request-review-submitted', suite: 'check-suite-completed' };
type Kind = keyof typeof FIXTURES;
interface Raw {
  review: Record<string, unknown>;
  check_suite: Record<string, unknown> & { pull_requests: unknown[] };
}

function delivery(kind: Kind, change: (raw: Raw) => void = () => undefined): GithubDelivery {
  const payload = JSON.parse(fixtureBody(FIXTURES[kind]).toString('utf8')) as Raw;
  change(payload);
  return {
    deliveryId: 'delivery-1',
    event: kind === 'review' ? 'pull_request_review' : 'check_suite',
    action: kind === 'review' ? 'submitted' : 'completed',
    installationId: 1n,
    payload,
    status: 'PENDING',
  };
}

const SOURCE = { deliveryId: 'delivery-1', repoId: 186853002n, installationId: 1n };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the review and check suite handlers', () => {
  it('hands over the review', async () => {
    const { handlers, apply } = setup();
    await handlers.review.handle(delivery('review'));
    expect(apply).toHaveBeenCalledWith({
      ...SOURCE,
      number: 2,
      review: {
        id: 237895671,
        userId: 21031067n,
        state: 'commented',
        submittedAt: new Date('2019-05-15T15:20:38Z'),
      },
    });
  });

  it('hands over the suite with the pull requests of this repository only', async () => {
    const { handlers, apply } = setup();
    await handlers.suite.handle(
      delivery('suite', ({ check_suite: suite }) => {
        suite.pull_requests.push({ number: 3, base: { repo: { id: 99 } } });
      }),
    );
    expect(apply).toHaveBeenCalledWith({
      ...SOURCE,
      numbers: [2],
      suite: {
        id: 118578147,
        headSha: SHA,
        conclusion: 'success',
        updatedAt: new Date('2019-05-15T15:21:14Z'),
      },
    });
  });

  it.each<[string, Kind, (raw: Raw) => void]>([
    ['a review of an account that is gone', 'review', (raw) => (raw.review.user = null)],
    ['a review that is not submitted', 'review', (raw) => (raw.review.submitted_at = null)],
    ['a suite without a result', 'suite', (raw) => (raw.check_suite.conclusion = null)],
  ])('writes nothing for %s', async (_, kind, change) => {
    const { handlers, apply, sync } = setup();
    await expect(handlers[kind].handle(delivery(kind, change))).resolves.toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });

  it.each<Kind>(['review', 'suite'])(
    'asks for the message of every pull request of a %s, after its commit',
    async (kind) => {
      const { handlers, apply, sync } = setup(['one', 'two']);
      await handlers[kind].handle(delivery(kind));
      expect(sync.mock.calls).toEqual(
        ['one', 'two'].map((pullRequestId) => [
          expect.objectContaining({
            projectRepoId: 'connection',
            pullRequestId,
            retryOf: RECEIVED_AT,
            beforeConnection: true,
          }) as unknown,
        ]),
      );
      expect(sync.mock.invocationCallOrder[0]).toBeGreaterThan(apply.mock.invocationCallOrder[0]!);
    },
  );

  it.each<Kind>(['review', 'suite'])(
    'tells the open tasks once of all the pull requests a %s changed, after its commit (UL-333)',
    async (kind) => {
      const { handlers, apply, changed } = setup(['one', 'two', 'three'], ['one', 'three']);
      await handlers[kind].handle(delivery(kind));
      expect(changed).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ projectRepoId: 'connection', projectId: 'project' }),
        ['one', 'three'],
      );
      expect(changed.mock.invocationCallOrder[0]).toBeGreaterThan(
        apply.mock.invocationCallOrder[0]!,
      );
    },
  );

  it.each<Kind>(['review', 'suite'])(
    'changes the messages of a %s first, and fails when the open tasks could not be told',
    async (kind) => {
      const { handlers, changed, sync } = setup(['one', 'two']);
      changed.mockRejectedValueOnce(new Error('stopped'));
      await expect(handlers[kind].handle(delivery(kind))).rejects.toThrow('stopped');
      expect(sync).toHaveBeenCalledTimes(2);
    },
  );

  it.each<Kind>(['review', 'suite'])('fails when the message of a %s does', async (kind) => {
    const { handlers, sync } = setup();
    sync.mockRejectedValueOnce(new Error('stopped'));
    await expect(handlers[kind].handle(delivery(kind))).rejects.toThrow('stopped');
  });

  it.each<Kind>(['review', 'suite'])(
    'ignores a %s without an installation or of a repository nobody connected',
    async (kind) => {
      const { handlers, apply, sync } = setup(null);
      const own = { ...delivery(kind), installationId: null };
      await expect(handlers[kind].handle(own)).rejects.toBeInstanceOf(GithubDeliveryIgnored);
      expect(apply).not.toHaveBeenCalled();
      await expect(handlers[kind].handle(delivery(kind))).rejects.toBeInstanceOf(
        GithubDeliveryIgnored,
      );
      expect(sync).not.toHaveBeenCalled();
    },
  );

  it.each<Kind>(['review', 'suite'])('rethrows an error on a %s without its text', async (kind) => {
    const { handlers, apply } = setup();
    apply.mockRejectedValueOnce(new TypeError('Invalid data: private'));
    await expect(handlers[kind].handle(delivery(kind))).rejects.toThrow(
      /^Pull request event not saved: TypeError$/,
    );
  });

  it('logs ids, the number and the action only', async () => {
    const lines: string[] = [];
    vi.spyOn(Logger.prototype, 'debug').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    await setup().handlers.review.handle(
      delivery('review', (raw) => (raw.review.body = 'Private text')),
    );
    await setup([]).handlers.suite.handle(delivery('suite'));
    expect(lines).toEqual([
      'GitHub delivery delivery-1: review of pull request 2 of repository 186853002, submitted, ' +
        'applied',
      'GitHub delivery delivery-1: check suite 118578147 of repository 186853002, 0 pull requests',
    ]);
  });
});
