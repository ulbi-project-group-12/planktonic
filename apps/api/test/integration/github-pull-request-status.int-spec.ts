// Reviews, review requests and checks of a pull request on real Postgres (UL-323): the three
// streams of events end in the same record whatever their order, repeats and timing. The rules
// themselves are the unit test of `pull-request-status.ts`.
import { beforeEach, describe, expect, it } from 'vitest';
import {
  connectRepository,
  createGithubProjects,
  useGithubDeliveries,
} from './support/github-deliveries.js';
import { useStand } from './support/stand.js';
import { caseTimeout } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const {
  store,
  storeReview,
  storeSuite,
  run,
  deliver,
  review,
  finish,
  overtaken,
  failOnceBeforeDone,
  transactions,
} = useGithubDeliveries(stand);

let projects: string[];

beforeEach(async () => {
  projects = await createGithubProjects(stand.prisma);
  await connectRepository(stand.prisma, projects[0]!);
});

const REPO = 186853002;

/** Fields of `pull_request`: its head and the ids of the people asked for a review. */
const pr = (sha: string, ...requested: number[]) => ({
  head: { ref: 'x', sha, repo: { id: REPO } },
  requested_reviewers: requested.map((id) => ({ id, login: `user-${String(id)}` })),
});

/** What the record of a pull request says, with the ids of those asked for a review. */
async function status(number = 2) {
  const { ciState, reviewState, reviewRequests } = await stand.prisma.pullRequest.findFirstOrThrow({
    where: { number },
    include: { reviewRequests: { orderBy: { githubUserId: 'asc' } } },
  });
  return {
    ciState,
    reviewState,
    requested: reviewRequests.map(({ githubUserId }) => Number(githubUserId)),
  };
}

describe('the reviews of a pull request on the stand (UL-323)', () => {
  it('follows the reviewers through approval, changes and a dismissal', async () => {
    await deliver('opened', { pr: pr('a1') });
    expect(await status()).toEqual({ ciState: null, reviewState: null, requested: [] });
    await expect(review('approved', { at: 2 })).resolves.toBe('DONE');
    expect(await status()).toMatchObject({ reviewState: 'APPROVED' });
    await review('changes_requested', { at: 3, user: 8 });
    expect(await status()).toMatchObject({ reviewState: 'CHANGES_REQUESTED' });
    await review('dismissed', { at: 3, user: 8 });
    expect(await status()).toMatchObject({ reviewState: 'APPROVED' });
    // A push and an edit carry no verdict and leave it as it is.
    await deliver('synchronize', { at: 4, pr: pr('b2') });
    expect(await status()).toMatchObject({ reviewState: 'APPROVED' });
  });

  it('keeps a dismissed review dismissed when its own event comes late', async () => {
    await deliver('opened');
    await review('dismissed', { at: 2 });
    await review('approved', { at: 2 });
    expect(await status()).toMatchObject({ reviewState: null });
  });

  it('counts the review with what a concurrent one left', async () => {
    await deliver('opened');
    const verdict = {
      state: 'CHANGES_REQUESTED',
      reviewId: 1,
      submittedAt: '2026-01-01T00:00:01Z',
    };
    const result = await overtaken(
      (tx) =>
        tx.pullRequest.updateMany({
          data: { reviews: { 8: { verdict, lastSubmittedAt: verdict.submittedAt } } },
        }),
      await storeReview('approved', { at: 2 }),
    );
    expect(result).toBe('DONE');
    expect(await status()).toMatchObject({ reviewState: 'CHANGES_REQUESTED' });
  });

  it('changes nothing when a review is delivered twice or retried after a later one', async () => {
    await deliver('opened');
    failOnceBeforeDone();
    const first = await storeReview('changes_requested', { at: 2 });
    await expect(run(first)).rejects.toThrow('unreachable');
    expect(await status()).toMatchObject({ reviewState: 'CHANGES_REQUESTED' });
    await review('approved', { at: 3 });
    await expect(run(first, 2)).resolves.toBe('DONE');
    await expect(run(first)).resolves.toBe('SKIPPED');
    expect(await status()).toMatchObject({ reviewState: 'APPROVED' });
  });
});

describe('the review requests of a pull request on the stand (UL-323)', () => {
  it('stores who is asked and removes who is not asked any more', async () => {
    await deliver('opened', { pr: pr('a1') });
    await deliver('review_requested', { at: 2, pr: pr('a1', 7, 8) });
    const [row] = await stand.prisma.pullRequestReviewRequest.findMany({
      orderBy: { githubUserId: 'asc' },
    });
    expect(row).toMatchObject({ githubUserId: 7n, login: 'user-7' });
    await expect(deliver('review_request_removed', { at: 3, pr: pr('a1', 8) })).resolves.toBe(
      'DONE',
    );
    expect(await status()).toMatchObject({ requested: [8] });
  });

  it('stores them on the first event seen and not from an older one', async () => {
    await deliver('synchronize', { at: 3, pr: pr('a1', 7) });
    await deliver('review_requested', { at: 2, pr: pr('a1', 7, 8) });
    expect(await status()).toMatchObject({ requested: [7] });
  });

  it('joins the requests made in one second', async () => {
    await deliver('review_requested', { at: 2, pr: pr('a1', 7, 8) });
    await deliver('review_requested', { at: 2, pr: pr('a1', 7) });
    expect(await status()).toMatchObject({ requested: [7, 8] });
  });

  it('ends a request with the review, a mere comment too', async () => {
    await deliver('review_requested', { pr: pr('a1', 7, 8) });
    await review('commented', { at: 2 });
    expect(await status()).toMatchObject({ requested: [8], reviewState: null });
  });

  it('does not ask again with an event from before the review that comes after it', async () => {
    await deliver('review_requested', { pr: pr('a1', 7) });
    await review('approved', { at: 3 });
    await deliver('synchronize', { at: 2, pr: pr('b2', 7) });
    expect(await status()).toMatchObject({ requested: [] });
    // Of the same second as the review.
    await deliver('edited', { at: 3, pr: pr('b2', 7) });
    expect(await status()).toMatchObject({ requested: [] });
  });

  it('keeps a request made after a review that comes late', async () => {
    await deliver('review_requested', { at: 3, pr: pr('a1', 7) });
    await review('approved', { at: 2 });
    expect(await status()).toMatchObject({ requested: [7], reviewState: 'APPROVED' });
  });

  it('does not bring a request back with the retry of an applied event', async () => {
    failOnceBeforeDone();
    const asked = await store('review_requested', { at: 2, pr: pr('a1', 7), reviewer: 7 });
    await expect(run(asked)).rejects.toThrow('unreachable');
    expect(await status()).toMatchObject({ requested: [7] });
    // In the same second, so only the mark of the delivery tells the retry from a later event.
    await deliver('review_request_removed', { at: 2, pr: pr('a1'), reviewer: 7 });
    expect(await status()).toMatchObject({ requested: [] });
    await expect(run(asked, 2)).resolves.toBe('DONE');
    expect(await status()).toMatchObject({ requested: [] });
  });
});

describe('the checks of a pull request on the stand (UL-323)', () => {
  it('takes the result of the head and ignores one of an older commit', async () => {
    await deliver('opened', { pr: pr('a1') });
    await expect(finish('a1', 'success', { at: 2 })).resolves.toBe('DONE');
    expect(await status()).toMatchObject({ ciState: 'SUCCESS' });
    // The push makes the result an old one.
    await deliver('synchronize', { at: 3, pr: pr('b2') });
    expect(await status()).toMatchObject({ ciState: null });
    await finish('b2', 'failure', { at: 4, id: 2 });
    await finish('a1', 'success', { at: 5, id: 3 });
    expect(await status()).toMatchObject({ ciState: 'FAILURE' });
  });

  it('shows a result that came before the push once the head moves there', async () => {
    await deliver('opened', { pr: pr('a1') });
    await finish('b2', 'success', { at: 3 });
    expect(await status()).toMatchObject({ ciState: null });
    await deliver('synchronize', { at: 2, pr: pr('b2') });
    expect(await status()).toMatchObject({ ciState: 'SUCCESS' });
  });

  it('changes nothing when a result is delivered twice or retried after a re-run', async () => {
    await deliver('opened', { pr: pr('a1') });
    failOnceBeforeDone();
    const passed = await storeSuite('a1', 'success', { at: 2 });
    await expect(run(passed)).rejects.toThrow('unreachable');
    await finish('a1', 'failure', { at: 3 });
    await expect(run(passed, 2)).resolves.toBe('DONE');
    await expect(run(passed)).resolves.toBe('SKIPPED');
    expect(await status()).toMatchObject({ ciState: 'FAILURE' });
  });

  it('counts the result with what a concurrent one left', async () => {
    await deliver('opened', { pr: pr('a1') });
    const failed = { conclusion: 'failure', updatedAt: '2026-01-01T00:00:01Z' };
    const result = await overtaken(
      (tx) => tx.pullRequest.updateMany({ data: { ciSuites: { a1: { 9: failed } } } }),
      await storeSuite('a1', 'success', { at: 2 }),
    );
    expect(result).toBe('DONE');
    expect(await status()).toMatchObject({ ciState: 'FAILURE' });
  });

  it('keeps both of two suites that finish at once', async () => {
    await deliver('opened', { pr: pr('a1') });
    const ids = [
      await storeSuite('a1', 'failure', { id: 1 }),
      await storeSuite('a1', 'success', { id: 2 }),
    ];
    await expect(Promise.all(ids.map((id) => run(id)))).resolves.toEqual(['DONE', 'DONE']);
    const { ciSuites } = await stand.prisma.pullRequest.findFirstOrThrow();
    expect(Object.keys((ciSuites as { a1: object }).a1)).toEqual(['1', '2']);
    expect(await status()).toMatchObject({ ciState: 'FAILURE' });
  });

  it('finds the open pull requests of a fork by the commit', async () => {
    await deliver('opened', { pr: pr('a1') });
    await deliver('opened', { number: 3, pr: pr('b2') });
    await deliver('closed', { number: 4, pr: { ...pr('a1'), state: 'closed' } });
    await finish('a1', 'success', { numbers: [] });
    expect(await status(2)).toMatchObject({ ciState: 'SUCCESS' });
    expect(await status(3)).toMatchObject({ ciState: null });
    expect(await status(4)).toMatchObject({ ciState: null });
  });

  it('does not take the number of another repository for one of its own', async () => {
    await deliver('opened', { pr: pr('a1') });
    // Stored under its commit, it would wait there for a push.
    await finish('b2', 'success', { baseRepoId: 99 });
    await expect(stand.prisma.pullRequest.findFirstOrThrow()).resolves.toMatchObject({
      ciSuites: {},
    });
  });

  it(
    'locks the pull requests of a suite by id before it writes one',
    async () => {
      await deliver('opened', { number: 2, pr: pr('a1') });
      await deliver('opened', { number: 3, pr: pr('a1') });
      // The higher number, stored last, gets the lowest id: neither order is that of the ids.
      const low = '00000000-0000-7000-8000-000000000001';
      await stand.prisma.pullRequest.updateMany({ where: { number: 3 }, data: { id: low } });
      const before = transactions();
      const result = await overtaken(
        (tx) => tx.$queryRaw`SELECT id FROM pull_requests WHERE id = ${low}::uuid FOR UPDATE`,
        await storeSuite('a1', 'success', { numbers: [2, 3] }),
        async () => {
          const free = await stand.prisma.$queryRaw<unknown[]>`
            SELECT id FROM pull_requests WHERE number = 2 FOR UPDATE SKIP LOCKED`;
          expect(free).toHaveLength(1);
        },
      );
      expect(result).toBe('DONE');
      expect(transactions() - before).toBe(1);
      for (const number of [2, 3])
        expect(await status(number)).toMatchObject({ ciState: 'SUCCESS' });
    },
    caseTimeout(2),
  );
});

describe('whose reviews and checks they are (UL-323)', () => {
  it('makes no record for a pull request it does not know', async () => {
    await expect(review('approved')).resolves.toBe('DONE');
    await expect(finish('a1', 'success')).resolves.toBe('DONE');
    await expect(stand.prisma.pullRequest.count()).resolves.toBe(0);
    // Not marked as applied: that tells the dropped ones.
    await expect(
      stand.prisma.githubDelivery.count({ where: { appliedAt: { not: null } } }),
    ).resolves.toBe(0);
  });

  it('writes a dropped review or result with its retry when the record has come meanwhile', async () => {
    const ids = [await storeReview('changes_requested'), await storeSuite('a1', 'failure')];
    for (const id of ids) {
      failOnceBeforeDone();
      await expect(run(id)).rejects.toThrow('unreachable');
    }
    await deliver('opened', { at: 2, pr: pr('a1') });
    for (const id of ids) await expect(run(id, 2)).resolves.toBe('DONE');
    expect(await status()).toMatchObject({
      ciState: 'FAILURE',
      reviewState: 'CHANGES_REQUESTED',
    });
    await expect(
      stand.prisma.githubDelivery.count({ where: { appliedAt: { not: null } } }),
    ).resolves.toBe(3);
  });

  it('ignores a repository that is not connected', async () => {
    await expect(review('approved', { repoId: 5 })).resolves.toBe('IGNORED');
    await expect(finish('a1', 'success', { repoId: 5 })).resolves.toBe('IGNORED');
  });

  it('ignores events of the repository connected before', async () => {
    await deliver('opened', { pr: pr('a1', 7) });
    const late = [await storeReview('approved'), await storeSuite('a1', 'success')];
    await stand.prisma.projectRepo.updateMany({ data: { repoId: 5 } });
    for (const id of late) await expect(run(id)).resolves.toBe('IGNORED');
    expect(await status()).toEqual({ ciState: null, reviewState: null, requested: [7] });
  });

  it('starts anew after a disconnect, but for the results of the commit', async () => {
    await deliver('opened', { pr: pr('a1', 7) });
    await review('approved', { user: 8 });
    await finish('a1', 'success');
    await stand.prisma.projectRepo.deleteMany();
    await expect(stand.prisma.pullRequestReviewRequest.count()).resolves.toBe(0);
    await connectRepository(stand.prisma, projects[1]!);
    await deliver('edited', { at: 2, pr: pr('a1') });
    // The results are read from the stored deliveries again (UL-1033); reviews are not.
    expect(await status()).toEqual({ ciState: 'SUCCESS', reviewState: null, requested: [] });
  });

  it('ends the same in every order of a push, a review and a result', async () => {
    const steps = (number: number) => [
      () => deliver('synchronize', { at: 3, number, pr: pr('b2', 8) }),
      () => review('approved', { at: 2, number }),
      () => finish('b2', 'failure', { at: 4, numbers: [number] }),
      () => finish('a1', 'success', { at: 2, numbers: [number], id: 2 }),
    ];
    const orders = [
      [0, 1, 2, 3],
      [3, 2, 1, 0],
      [2, 0, 3, 1],
      [1, 3, 0, 2],
    ];
    for (const [index, order] of orders.entries()) {
      const number = index + 1;
      await deliver('opened', { number, pr: pr('a1', 7, 8) });
      for (const step of order) await expect(steps(number)[step]!()).resolves.toBe('DONE');
      expect(await status(number)).toEqual({
        ciState: 'FAILURE',
        reviewState: 'APPROVED',
        requested: [8],
      });
    }
  });
});
