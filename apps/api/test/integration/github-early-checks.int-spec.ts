// The results of the checks that came before the pull request had their commit, on real Postgres
// (UL-1033): read again from the stored deliveries. The merging is the unit test of
// `stored-results.ts`.
import type { Queue } from 'bullmq';
import { beforeEach, describe, expect, it } from 'vitest';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { storedResultsQuery } from '../../src/modules/github/pull-requests/pull-request-status.repository.js';
import { MAX_SUITES } from '../../src/modules/github/pull-requests/pull-request-status.js';
import { MAX_STORED_RESULTS } from '../../src/modules/github/pull-requests/stored-results.js';
import {
  RETENTION_LIMITS,
  RetentionSweepProcessor,
} from '../../src/modules/retention/retention-sweep.processor.js';
import { RetentionRepository } from '../../src/modules/retention/retention.repository.js';
import {
  connectRepository,
  createGithubProjects,
  useGithubDeliveries,
} from './support/github-deliveries.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const { store, storeSuite, run, deliver, finish, overtaken, failOnceBeforeDone } =
  useGithubDeliveries(stand);

const REPO = 186853002;
let projects: string[];

beforeEach(async () => {
  projects = await createGithubProjects(stand.prisma);
  await connectRepository(stand.prisma, projects[0]!);
});

/** `pull_request` with this head; from a fork unless `repo` is the repository itself. */
const head = (sha: string, repo = REPO) => ({ head: { ref: 'x', sha, repo: { id: repo } } });
const record = (number = 2) =>
  stand.prisma.pullRequest.findFirstOrThrow({
    where: { number },
    select: { ciState: true, ciSuites: true },
  });
const ciState = async (number = 2) => (await record(number)).ciState;

describe('results from before the pull request had the commit (UL-1033)', () => {
  it('counts a check that failed before the pull request was opened', async () => {
    await expect(finish('a1', 'failure', { numbers: [] })).resolves.toBe('DONE');
    await deliver('opened', { at: 2, pr: head('a1') });
    expect(await ciState()).toBe('FAILURE');
    await finish('a1', 'success', { at: 3, id: 2 });
    expect(await ciState()).toBe('FAILURE');
    // Its re-run passes.
    await finish('a1', 'success', { at: 4 });
    expect(await ciState()).toBe('SUCCESS');
  });

  it('counts the result of a fork that came before its push', async () => {
    await deliver('opened', { pr: head('a1', 99) });
    await finish('b2', 'failure', { at: 3, numbers: [] });
    expect(await ciState()).toBeNull();
    await deliver('synchronize', { at: 2, pr: head('b2', 99) });
    expect(await ciState()).toBe('FAILURE');
  });

  it('knows the results of a forgotten commit when it is the head again', async () => {
    await deliver('opened', { pr: head('a1') });
    await finish('a1', 'failure');
    for (const [index, sha] of ['b1', 'b2', 'b3', 'b4'].entries()) {
      await deliver('synchronize', { at: 2 + index, pr: head(sha) });
      await finish(sha, 'success', { at: 2 + index, id: 2 + index });
    }
    expect(Object.keys((await record()).ciSuites as object)).not.toContain('a1');
    await deliver('synchronize', { at: 9, pr: head('a1') });
    expect(await ciState()).toBe('FAILURE');
  });

  it('changes nothing with a repeated or retried event', async () => {
    await finish('a1', 'failure', { numbers: [] });
    failOnceBeforeDone();
    const opened = await store('opened', { at: 2, pr: head('a1') });
    await expect(run(opened)).rejects.toThrow('unreachable');
    const first = await record();
    expect(first.ciState).toBe('FAILURE');
    await expect(run(opened, 2)).resolves.toBe('DONE');
    await expect(run(opened)).resolves.toBe('SKIPPED');
    expect(await record()).toEqual(first);
    // Another event of the same head reads the same results again.
    await deliver('edited', { at: 3, pr: head('a1') });
    expect(await record()).toEqual(first);
  });

  it('makes up for a worker that did not read them with the next event', async () => {
    await finish('a1', 'failure', { numbers: [] });
    await deliver('opened', { pr: head('a1') });
    await stand.prisma.pullRequest.updateMany({ data: { ciSuites: {}, ciState: null } });
    await deliver('edited', { at: 2, pr: head('a1') });
    expect(await ciState()).toBe('FAILURE');
  });
});

describe('which stored deliveries count (UL-1033)', () => {
  it.each(['PENDING', 'DONE', 'IGNORED', 'FAILED'] as const)('one that is %s', async (status) => {
    const deliveryId = await storeSuite('a1', 'failure', { numbers: [] });
    await stand.prisma.githubDelivery.update({
      where: { deliveryId },
      data: { status, appliedAt: new Date() },
    });
    await deliver('opened', { pr: head('a1') });
    expect(await ciState()).toBe('FAILURE');
  });

  it('none of another repository, installation, commit or action', async () => {
    await storeSuite('a1', 'failure', { repoId: 5 });
    await storeSuite('b2', 'failure');
    const [installation, action] = [
      await storeSuite('a1', 'failure'),
      await storeSuite('a1', 'failure'),
    ];
    await stand.prisma.githubDelivery.update({
      where: { deliveryId: installation },
      data: { installationId: 2 },
    });
    await stand.prisma.githubDelivery.update({
      where: { deliveryId: action },
      data: { action: 'requested' },
    });
    await deliver('opened', { pr: head('a1') });
    expect(await record()).toEqual({ ciState: null, ciSuites: {} });
  });

  it('one stored while the event waits for the connection, and once more on its own', async () => {
    let late = '';
    const result = await overtaken(
      (tx) => tx.$queryRaw`SELECT id FROM project_repos FOR NO KEY UPDATE`,
      await store('opened', { pr: head('a1') }),
      async () => {
        late = await storeSuite('a1', 'failure', { numbers: [] });
      },
    );
    expect(result).toBe('DONE');
    const first = await record();
    expect(first.ciState).toBe('FAILURE');
    await expect(run(late)).resolves.toBe('DONE');
    expect(await record()).toEqual(first);
  });

  it('a result and the opening handled at once, whichever is first', async () => {
    const ids = [
      await storeSuite('a1', 'failure', { numbers: [] }),
      await store('opened', { pr: head('a1') }),
    ];
    await expect(Promise.all(ids.map((id) => run(id)))).resolves.toEqual(['DONE', 'DONE']);
    expect(await ciState()).toBe('FAILURE');
  });

  it('one that cannot be parsed keeps the commit from SUCCESS and stops nothing', async () => {
    await storeSuite('a1', 5 as unknown as string, { numbers: [] });
    await finish('a1', 'success', { id: 2, numbers: [] });
    await expect(deliver('opened', { pr: head('a1') })).resolves.toBe('DONE');
    expect(await ciState()).toBe('NEUTRAL');
    await finish('a1', 'success', { at: 3, id: 3 });
    expect(await ciState()).toBe('NEUTRAL');
  });

  it('the newest ones up to the limit, and never SUCCESS there', async () => {
    const passed = await storeSuite('a1', 'success', { numbers: [] });
    const copy = (count: number) =>
      stand.prisma.$executeRaw`
        INSERT INTO github_deliveries (delivery_id, event, action, installation_id, payload)
        SELECT gen_random_uuid()::text, event, action, installation_id, payload
        FROM github_deliveries, generate_series(1, ${count}::int) WHERE delivery_id = ${passed}`;
    await copy(MAX_STORED_RESULTS - 2);
    await deliver('opened', { number: 2, pr: head('a1') });
    expect(await ciState(2)).toBe('SUCCESS');
    // The oldest of all is a failure, which is not read any more.
    const deliveryId = await storeSuite('a1', 'failure', { id: 2, numbers: [] });
    await stand.prisma.githubDelivery.update({
      where: { deliveryId },
      data: { receivedAt: new Date('2025-01-01T00:00:00Z') },
    });
    await copy(1);
    await deliver('opened', { number: 3, pr: head('a1') });
    expect(await ciState(3)).toBe('NEUTRAL');
  });

  it('the later result of a suite that was cut at the limit, when its older failure comes late', async () => {
    await deliver('opened', { pr: head('a1') });
    await finish('a1', 'success', { at: 2 });
    // The record as a hundred later suites leave it: suite 1 is cut.
    const passed = { conclusion: 'success', updatedAt: '2026-01-01T00:00:10Z' };
    const others = Object.fromEntries(
      Array.from({ length: MAX_SUITES }, (_, index) => [String(index + 2), passed]),
    );
    await stand.prisma.pullRequest.updateMany({
      data: { ciSuites: { a1: others }, ciState: 'NEUTRAL' },
    });
    await finish('a1', 'failure', { at: 1 });
    expect(await ciState()).toBe('NEUTRAL');
  });

  it('are found through their index', async () => {
    const query = storedResultsQuery({ repoId: BigInt(REPO), installationId: 1n }, 'a1');
    const plan = await stand.prisma.$transaction(async (tx) => {
      // On an empty table the planner would rather read it whole.
      await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
      return tx.$queryRaw(Prisma.sql`EXPLAIN ${query}`);
    });
    const text = JSON.stringify(plan);
    expect(text).toContain('github_deliveries_check_suite_commit_idx');
    // By the commit, and not a walk through the whole index.
    expect(text).toMatch(/Index Cond: [^"]*head_sha/);
  });
});

describe('the clean-up of old deliveries (UL-910)', () => {
  const sweep = (limits = RETENTION_LIMITS) =>
    new RetentionSweepProcessor(
      new RetentionRepository(stand.apps[0]!.get(PrismaService)),
      new MetricsService(),
      {} as Queue,
    ).sweep(limits);
  const settled = async (deliveryId: string, days: number) => {
    const processedAt = new Date(Date.now() - days * 24 * 60 * 60_000);
    await stand.prisma.githubDelivery.update({
      where: { deliveryId },
      data: { status: 'DONE', processedAt },
    });
  };

  it('keeps an old failure while a newer pass of the same commit is kept', async () => {
    const failed = await storeSuite('a1', 'failure', { numbers: [] });
    const passed = await storeSuite('a1', 'success', { id: 2, numbers: [] });
    const other = await storeSuite('b2', 'failure', { id: 3, numbers: [] });
    await settled(failed, 31);
    await settled(other, 31);
    await settled(passed, 29);

    expect(await sweep()).toMatchObject({ github_deliveries: 1 });
    await deliver('opened', { pr: head('a1') });
    expect(await ciState()).toBe('FAILURE');

    // Once all of them are old they go together, and the record keeps what it has.
    await settled(passed, 31);
    expect(await sweep()).toMatchObject({ github_deliveries: 2 });
    await deliver('edited', { at: 2, pr: head('a1') });
    expect(await ciState()).toBe('FAILURE');
  });

  it('never leaves a pass without the failure next to it, wherever a run ends', async () => {
    for (const sha of ['a1', 'b2']) {
      await settled(await storeSuite(sha, 'failure', { id: 1, numbers: [] }), 32);
      await settled(await storeSuite(sha, 'success', { id: 2, numbers: [] }), 31);
    }
    expect(await sweep({ batch: 1, batches: 1, pauseMs: 0 })).toMatchObject({
      github_deliveries: 2,
    });
    await deliver('opened', { number: 2, pr: head('a1') });
    await deliver('opened', { number: 3, pr: head('b2') });
    // One commit is as before, the other has no results at all.
    expect(new Set([await ciState(2), await ciState(3)])).toEqual(new Set(['FAILURE', null]));
  });
});
