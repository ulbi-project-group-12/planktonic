// A request for a review moves the task to Review on real Postgres (UL-204): once for each person
// newly asked, and only with the switch on. Which event asks for the move is the unit test of
// `pull-request-rules.ts`.
import { describe, expect, it } from 'vitest';
import { titled, useGithubBoard } from './support/github-board.js';
import { useGithubDeliveries } from './support/github-deliveries.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const github = useGithubDeliveries(stand);
const { store, run, deliver, review, failOnceBeforeDone, published } = github;
const { created, task, drag, takeBack, status } = useGithubBoard(stand, github);

const ANN = { id: 7, login: 'ann' };
const BOB = { id: 8, login: 'bob' };

/** Pull request 2 of WEB-1 with these people asked. */
const asking = (people: object[], pr: object = {}) =>
  titled('WEB-1', { requested_reviewers: people, ...pr });
const request = (at: number, people: object[] = [ANN], reviewer = 7) =>
  deliver('review_requested', { at, reviewer, ...asking(people) });

const setRules = (rules: Record<string, boolean>) =>
  stand.prisma.projectRepo.updateMany({ data: { rules } });
const onlyRequests = () => setRules({ prOpenedToReview: false, reviewRequestedToReview: true });

/** The pull request is open and linked, and nobody is asked yet. */
async function opened(): Promise<void> {
  await onlyRequests();
  await deliver('opened', { at: 1, ...asking([]) });
  expect(await status()).toEqual(['TODO', 0]);
}

describe('a review request and its task on the stand (UL-204)', () => {
  it('moves the task with one event by GitHub and tells the boards', async () => {
    await opened();
    const id = await store('review_requested', { at: 2, reviewer: 7, ...asking([ANN]) });
    await expect(run(id)).resolves.toBe('DONE');
    const { events } = await task();
    const { id: pullRequestId } = await stand.prisma.pullRequest.findFirstOrThrow();
    expect(events).toEqual([
      expect.objectContaining({
        actorType: 'GITHUB',
        kind: 'STATUS',
        after: expect.objectContaining({ category: 'REVIEW' }) as unknown,
        deliveryId: id,
        pullRequestId,
      }),
    ]);
    expect(published().map(({ event }) => event)).toEqual(['task:moved', 'task:updated']);
    await takeBack();
    await expect(run(id)).resolves.toBe('SKIPPED');
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
  });

  it('does nothing while the rule is off, also for a rule stored before it', async () => {
    await setRules({ prOpenedToReview: false });
    await deliver('opened', { at: 1, ...asking([]) });
    await request(2);
    expect(await status()).toEqual(['TODO', 0]);
    // Turned on, it catches nothing up.
    await onlyRequests();
    await deliver('synchronize', { at: 3, ...asking([ANN]) });
    expect(await status()).toEqual(['TODO', 0]);
  });

  it('moves again for a new person after somebody took the task back, not for a repeat', async () => {
    await opened();
    await request(2);
    await takeBack();
    await request(3);
    await deliver('synchronize', { at: 4, ...asking([ANN]) });
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
    await request(5, [ANN, BOB], 8);
    expect(await status()).toEqual(['REVIEW', 2]);
  });

  it('moves nothing when a request is taken away', async () => {
    await opened();
    await request(2);
    await takeBack();
    await deliver('review_request_removed', { at: 3, reviewer: 7, ...asking([]) });
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
  });

  it('moves nothing for a request older than the record', async () => {
    await opened();
    await deliver('synchronize', { at: 3, ...asking([]) });
    await request(2);
    expect(await status()).toEqual(['TODO', 0]);
    expect(await stand.prisma.pullRequestReviewRequest.count()).toBe(0);
  });

  it('moves it with the push that overtook the request, once', async () => {
    await opened();
    await deliver('synchronize', { at: 3, ...asking([ANN]) });
    expect(await status()).toEqual(['REVIEW', 1]);
    await takeBack();
    await request(2);
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
  });

  it('adds nobody and moves nothing with a push older than the review', async () => {
    await opened();
    await request(2);
    await takeBack();
    await review('approved', { at: 4 });
    await deliver('synchronize', { at: 3, ...asking([ANN]) });
    expect(await stand.prisma.pullRequestReviewRequest.count()).toBe(0);
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
    // Asked again after the review is a request of its own.
    await request(5);
    expect(await status()).toEqual(['REVIEW', 2]);
  });

  it('does not count a name that a push of the second of its removal brings back', async () => {
    await opened();
    await request(2);
    await takeBack();
    await deliver('review_request_removed', { at: 3, reviewer: 7, ...asking([]) });
    await deliver('synchronize', { at: 3, ...asking([ANN]) });
    expect(await stand.prisma.pullRequestReviewRequest.count()).toBe(1);
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
  });

  it.each([
    ['ready_for_review', ['TODO', 0]],
    ['opened', ['REVIEW', 1]],
  ])('on first sight of a new one by %s with people asked: %j', async (action, result) => {
    await onlyRequests();
    await deliver(action, asking([ANN], created()));
    expect(await status()).toEqual(result);
  });

  const CLOSED_ASKING = asking([ANN], { state: 'closed', merged: false });
  const closeAndReopen = async (order: string) => {
    const deliveries = [
      () => deliver('closed', { at: 3, ...CLOSED_ASKING }),
      () => deliver('reopened', { at: 4, ...asking([ANN]) }),
    ];
    if (order === 'reopening') deliveries.reverse();
    for (const next of deliveries) await next();
  };

  it.each(['close', 'reopening'])('ends in Review when the %s comes first', async (order) => {
    await opened();
    await request(2);
    await closeAndReopen(order);
    expect((await status())[0]).toBe('REVIEW');
  });

  it.each(['close', 'reopening'])(
    'moves a task that was taken back before both, the %s first',
    async (order) => {
      await opened();
      await request(2);
      await takeBack();
      await closeAndReopen(order);
      expect(await status()).toEqual(['REVIEW', 2]);
    },
  );

  it('moves nothing for a draft, nor when it is ready with the same people', async () => {
    await onlyRequests();
    await deliver('opened', { at: 1, ...asking([], { draft: true }) });
    await deliver('review_requested', { at: 2, reviewer: 7, ...asking([ANN], { draft: true }) });
    await deliver('ready_for_review', { at: 3, ...asking([ANN]) });
    expect(await status()).toEqual(['TODO', 0]);
  });

  it('leaves alone a task a person took back while the delivery waited', async () => {
    await opened();
    const id = await store('review_requested', { at: 2, reviewer: 7, ...asking([ANN]) });
    await takeBack();
    await expect(run(id)).resolves.toBe('DONE');
    expect(await status()).toEqual(['IN_PROGRESS', 0]);
  });

  it('only tells again what it did when an attempt failed after the commit', async () => {
    await opened();
    failOnceBeforeDone();
    const id = await store('review_requested', { at: 2, reviewer: 7, ...asking([ANN]) });
    await expect(run(id)).rejects.toThrow('unreachable');
    await takeBack();
    await expect(run(id, 2)).resolves.toBe('DONE');
    expect(await status()).toEqual(['IN_PROGRESS', 1]);
  });

  it('moves once with one event when the opening has reviewers and both rules are on', async () => {
    await setRules({ reviewRequestedToReview: true });
    // Created after the connection, so that both rules see it.
    const id = await store('opened', asking([ANN, BOB], created()));
    await expect(run(id)).resolves.toBe('DONE');
    expect(await status()).toEqual(['REVIEW', 1]);
    expect(await stand.prisma.taskEvent.count({ where: { deliveryId: id } })).toBe(1);
  });

  it('takes the task back after a close, also with the opening rule off', async () => {
    await opened();
    await request(2);
    await deliver('closed', { at: 3, ...asking([ANN], { state: 'closed', merged: false }) });
    expect(await status()).toEqual(['IN_PROGRESS', 2]);
  });

  it('leaves a task a person had put in Review when the pull request closes', async () => {
    await opened();
    expect(await drag('REVIEW')).toBe(200);
    await request(2);
    await deliver('closed', { at: 3, ...asking([ANN], { state: 'closed', merged: false }) });
    expect(await status()).toEqual(['REVIEW', 0]);
  });
});
