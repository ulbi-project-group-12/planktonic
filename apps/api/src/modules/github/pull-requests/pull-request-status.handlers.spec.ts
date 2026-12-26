// UL-323: what the review and check suite handlers hand over and ignore, and that nothing private
// reaches a log line or an error.
import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixtureBody } from '../../../../test/fixtures/github-webhooks/send.js';
import { type GithubDelivery, GithubDeliveryIgnored } from '../github-events.js';
import { CheckSuiteHandler } from './check-suite.handler.js';
import { PullRequestReviewHandler } from './pull-request-review.handler.js';
import type { PullRequestStatusRepository } from './pull-request-status.repository.js';

const SHA = 'ec26c3e57ca3a959ca5aad62de7213c562f8c821';

function setup(pullRequestIds: string[] | null = ['record']) {
  const apply = vi.fn(() =>
    Promise.resolve(pullRequestIds && { projectId: 'project', pullRequestIds }),
  );
  const repository = {
    applyReview: apply,
    applyCheckSuite: apply,
  } as unknown as PullRequestStatusRepository;
  return {
    apply,
    handlers: {
      review: new PullRequestReviewHandler(repository),
      suite: new CheckSuiteHandler(repository),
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
    const { handlers, apply } = setup();
    await expect(handlers[kind].handle(delivery(kind, change))).resolves.toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
  });

  it.each<Kind>(['review', 'suite'])(
    'ignores a %s without an installation or of a repository nobody connected',
    async (kind) => {
      const { handlers, apply } = setup(null);
      const own = { ...delivery(kind), installationId: null };
      await expect(handlers[kind].handle(own)).rejects.toBeInstanceOf(GithubDeliveryIgnored);
      expect(apply).not.toHaveBeenCalled();
      await expect(handlers[kind].handle(delivery(kind))).rejects.toBeInstanceOf(
        GithubDeliveryIgnored,
      );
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
