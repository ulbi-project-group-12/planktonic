// UL-336: what the browser story sends and does before it runs in CI. The built deliveries pass
// the api's own signature check and parser, move the task as the story expects, and the script
// that connects the repository refuses every database but the e2e one. No database is needed.
import { inspect } from 'node:util';
import { RepoRulesSchema } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { requireE2eDatabase } from '../prisma/e2e-database.js';
import {
  parsePullRequestPayload,
  requestedReviewersOf,
  snapshotOf,
} from '../src/modules/github/pull-requests/pull-request-payload.js';
import { automaticMoves } from '../src/modules/github/pull-requests/pull-request-rules.js';
import { isValidWebhookSignature } from '../src/modules/github/webhook-signature.js';
import { parsePullRequestTaskLinks } from '../src/modules/tasks/pr-task-links.js';
import { nextSecond, pullRequestDelivery } from './fixtures/github-webhooks/scenario.js';
import { fixtureBody } from './fixtures/github-webhooks/send.js';

const SECRET = 'unit-test-webhook-secret-0123456789abcdef';
const RUN = { repoId: 4_200_000_001, number: 7, pullRequestId: 4_200_000_002, title: 'WEB-1 fix' };
const CONNECTED_AT = new Date('2026-05-01T10:00:00.400Z');
const OPENED_AT = nextSecond(CONNECTED_AT.getTime());
const MERGED_AT = new Date(OPENED_AT.getTime() + 2000);

function build(step: 'opened' | 'merged') {
  const at = step === 'opened' ? OPENED_AT : MERGED_AT;
  const delivery = pullRequestDelivery(
    RUN,
    { step, openedAt: OPENED_AT, at, deliveryId: `id-${step}` },
    SECRET,
  );
  const event = parsePullRequestPayload(JSON.parse(delivery.body.toString('utf8')));
  return { delivery, event, snapshot: snapshotOf(event) };
}

describe('the deliveries of the GitHub browser story', () => {
  it.each(['opened', 'merged'] as const)('signs the %s delivery over the bytes sent', (step) => {
    const { delivery } = build(step);
    const signature = delivery.headers['x-hub-signature-256'];

    expect(delivery.headers['x-github-event']).toBe('pull_request');
    expect(delivery.headers['x-github-delivery']).toBe(`id-${step}`);
    expect(isValidWebhookSignature(SECRET, delivery.body, signature)).toBe(true);
    expect(isValidWebhookSignature(`${SECRET}x`, delivery.body, signature)).toBe(false);
  });

  it('puts the run into the fixture and leaves the file alone', () => {
    const before = fixtureBody('pull-request-opened');
    const { event, snapshot } = build('opened');

    expect(event.repository.id).toBe(BigInt(RUN.repoId));
    expect(event.pull_request.number).toBe(RUN.number);
    expect(event.pull_request.id).toBe(BigInt(RUN.pullRequestId));
    expect(snapshot).toMatchObject({
      title: RUN.title,
      url: 'https://github.com/Codertocat/Hello-World/pull/7',
      state: 'OPEN',
      isFork: false,
      githubUpdatedAt: OPENED_AT,
    });
    expect(requestedReviewersOf(event)).toEqual([]);
    expect(fixtureBody('pull-request-opened').equals(before)).toBe(true);
  });

  it('names the task so that the pull request drives it', () => {
    const { event, snapshot } = build('opened');
    const links = parsePullRequestTaskLinks({
      projectKey: 'WEB',
      title: snapshot.title,
      body: event.pull_request.body ?? null,
      branch: snapshot.headRef,
      isRevert: snapshot.isRevert,
      isFork: snapshot.isFork,
      isBot: snapshot.isBot,
    });

    expect(links).toEqual([{ key: 'WEB-1', number: 1, source: 'TITLE', drives: true }]);
  });

  it('moves the task to review when opened and to done when merged', () => {
    const opened = build('opened');
    const merged = build('merged');
    const common = {
      receivedAt: new Date(OPENED_AT.getTime()),
      reviewerAdded: false,
      reviewPending: false,
      linksCurrent: true,
      createdAt: OPENED_AT,
      connectedAt: CONNECTED_AT,
    };
    const rules = RepoRulesSchema.parse({});

    const first = automaticMoves(
      {
        ...common,
        action: 'opened',
        prev: null,
        next: opened.snapshot,
        mergedAt: null,
        links: { driving: ['task'], newlyDriving: ['task'] },
      },
      rules,
    );
    const second = automaticMoves(
      {
        ...common,
        action: 'closed',
        prev: opened.snapshot,
        next: merged.snapshot,
        mergedAt: merged.event.pull_request.merged_at ?? null,
        links: { driving: ['task'], newlyDriving: [] },
      },
      rules,
    );

    expect(first.map(({ to, taskIds }) => [to, taskIds])).toEqual([['REVIEW', ['task']]]);
    expect(second.map(({ to, taskIds }) => [to, taskIds])).toEqual([['DONE', ['task']]]);
  });
});

describe('the database guard of the connect script', () => {
  const run = (DATABASE_URL?: string, E2E_ALLOW_NONLOCAL?: string) => () =>
    requireE2eDatabase({ DATABASE_URL, E2E_ALLOW_NONLOCAL });

  it('takes the database of the e2e stand', () => {
    const url = 'postgresql://app:pw@127.0.0.1:5432/app_e2e';
    expect(run(url)()).toBe(url);
    expect(run('postgresql://app:pw@db.internal/app_e2e', 'true')()).toContain('app_e2e');
  });

  it.each([
    undefined,
    'postgresql://app:pw@127.0.0.1:5432/app',
    'postgresql://app:pw@127.0.0.1:5432/app_e2e_copy',
    'postgresql://app:pw@127.0.0.1:5432/app?schema=app_e2e',
    'postgresql://app:pw@db.internal:5432/app_e2e',
    'postgresql://app:pw@localhost/app_e2e?host=db.internal',
  ])('refuses %s', (url) => {
    expect(run(url)).toThrow();
  });

  // Node's own parse error carries the whole address in `input`, and an uncaught one is printed.
  it('prints no password of an address it cannot read', () => {
    let thrown: unknown;
    try {
      run('postgresql://app:hidden-password@127.0.0.1:bad/app_e2e')();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(inspect(thrown, { depth: null })).not.toContain('hidden-password');
  });
});
