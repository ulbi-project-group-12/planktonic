// UL-322: what the handler ignores, and that nothing private reaches a log line or an error.
import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixtureBody } from '../../../../test/fixtures/github-webhooks/send.js';
import { type GithubDelivery, GithubDeliveryIgnored } from '../github-events.js';
import { PullRequestEventsHandler } from './pull-request-events.handler.js';
import type { PullRequestsRepository } from './pull-requests.repository.js';

const TITLE = 'Update the README';
const BODY = 'This is a pretty simple change that we need to pull into master.';

function setup(applied: boolean | null = true, dropped = 0) {
  const links = { driving: [], newlyDriving: [], changed: ['task'], dropped };
  const applyEvent = vi.fn(() =>
    Promise.resolve(applied === null ? null : { applied, projectRepoId: 'connection', links }),
  );
  const repository = { applyEvent } as unknown as PullRequestsRepository;
  return { handler: new PullRequestEventsHandler(repository), applyEvent };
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
        body: BODY,
        requestedReviewers: [{ githubUserId: 5346n, login: 'octocat' }],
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

  it('ignores an event without an installation or of a repository nobody connected', async () => {
    const { handler, applyEvent } = setup();
    await expect(handler.handle(delivery(null))).rejects.toBeInstanceOf(GithubDeliveryIgnored);
    expect(applyEvent).not.toHaveBeenCalled();
    await expect(setup(null).handler.handle(delivery())).rejects.toBeInstanceOf(
      GithubDeliveryIgnored,
    );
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
    await setup(true, 7).handler.handle(delivery());
    expect(lines).toEqual([
      'GitHub delivery delivery-1: pull request 2 of repository 186853002, opened, applied, ' +
        'task links changed: 1',
      'GitHub delivery delivery-1: pull request 2 of repository 186853002 names too many tasks, ' +
        '7 not linked',
    ]);
  });
});
