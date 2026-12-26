// UL-322: what the handler ignores, and that nothing private reaches a log line or an error.
import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixtureBody } from '../../../../test/fixtures/github-webhooks/send.js';
import { type GithubDelivery, GithubDeliveryIgnored } from '../github-events.js';
import { PullRequestEventsHandler } from './pull-request-events.handler.js';
import type { PullRequestsRepository } from './pull-requests.repository.js';

const TITLE = 'Update the README';

/** The `updated_at` of the fixture. */
const EVENT_TIME = '2019-05-15T15:20:33Z';

/** A repository that answers `applied`, with a record last written from an event of `recordTime`. */
function setup(applied: boolean | null = true, recordTime = EVENT_TIME) {
  const next = { githubUpdatedAt: new Date(recordTime) };
  const applyEvent = vi.fn(() =>
    Promise.resolve(applied === null ? null : { applied, projectRepoId: 'connection', next }),
  );
  const refreshRepository = vi.fn(() => Promise.resolve());
  const repository = { applyEvent, refreshRepository } as unknown as PullRequestsRepository;
  return { handler: new PullRequestEventsHandler(repository), applyEvent, refreshRepository };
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
  it('hands over the repository and the installation of the event, then its current name', async () => {
    const { handler, applyEvent, refreshRepository } = setup();
    await handler.handle(delivery());
    expect(applyEvent).toHaveBeenCalledWith(
      expect.objectContaining({ repoId: 186853002n, installationId: 1n, number: 2 }),
    );
    expect(refreshRepository).toHaveBeenCalledWith('connection', {
      fullName: 'Codertocat/Hello-World',
      isPrivate: false,
    });
  });

  it('does not take the repository name from an outdated event', async () => {
    const { handler, refreshRepository } = setup(false, '2019-05-15T15:20:34Z');
    await handler.handle(delivery());
    expect(refreshRepository).not.toHaveBeenCalled();
  });

  it('takes it from a retry of the event the record was written from', async () => {
    // `opened` is not applied twice, but its first attempt may have failed before the refresh.
    const { handler, refreshRepository } = setup(false);
    await handler.handle(delivery());
    expect(refreshRepository).toHaveBeenCalledOnce();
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
    vi.spyOn(Logger.prototype, 'debug').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    await setup().handler.handle(delivery());
    expect(lines).toEqual([
      'GitHub delivery delivery-1: pull request 2 of repository 186853002, opened, applied',
    ]);
  });
});
