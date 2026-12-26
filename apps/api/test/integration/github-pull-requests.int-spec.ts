// The record of a pull request on real Postgres (UL-322): whatever the order, the repeats and the
// timing of the deliveries, one row in the right state; and only for the project the repository is
// connected to at that moment. Deliveries are stored as the route stores them and given to the
// worker's processor directly, so each test decides the order.
import { beforeEach, describe, expect, it } from 'vitest';
import {
  type Change,
  connectRepository,
  createGithubProjects,
  useGithubDeliveries,
} from './support/github-deliveries.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const { store, run, deliver, overtaken, failOnceBeforeDone } = useGithubDeliveries(stand);
let projects: string[];

beforeEach(async () => {
  projects = await createGithubProjects(stand.prisma);
  await connectRepository(stand.prisma, projects[0]!);
});

const rows = () => stand.prisma.pullRequest.findMany({ orderBy: { number: 'asc' } });

async function onlyRow() {
  const all = await rows();
  expect(all).toHaveLength(1);
  return all[0]!;
}

const MERGED = { state: 'closed', merged: true };
const CLOSED = { state: 'closed', merged: false };

describe('the record of a pull request on the stand (UL-322)', () => {
  it('follows the pull request from opened to merged in one row', async () => {
    await expect(deliver('opened', { pr: { draft: true } })).resolves.toBe('DONE');
    expect(await onlyRow()).toMatchObject({ number: 2, state: 'OPEN', draft: true });
    await deliver('ready_for_review', { at: 2 });
    expect(await onlyRow()).toMatchObject({ draft: false });
    await deliver('synchronize', { at: 3, pr: { head: { ref: 'x', sha: 'b1', repo: null } } });
    expect(await onlyRow()).toMatchObject({ headSha: 'b1', headRef: 'x', isFork: true });
    await deliver('closed', { at: 4, pr: CLOSED });
    expect(await onlyRow()).toMatchObject({ state: 'CLOSED' });
    await deliver('reopened', { at: 4 });
    expect(await onlyRow()).toMatchObject({ state: 'OPEN' });
    await deliver('closed', { at: 5, pr: MERGED });
    expect(await onlyRow()).toMatchObject({ state: 'MERGED' });
  });

  it('ends the same whatever the order of the deliveries', async () => {
    const events: [string, Change][] = [
      ['opened', { at: 1 }],
      ['edited', { at: 2, pr: { title: 'Edited' } }],
      ['closed', { at: 3, pr: { ...MERGED, title: 'Edited' } }],
    ];
    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ];
    for (const [index, order] of orders.entries()) {
      for (const step of order) {
        const [action, change] = events[step]!;
        await expect(deliver(action, { ...change, number: index + 1 })).resolves.toBe('DONE');
      }
    }
    const all = await rows();
    expect(all).toHaveLength(orders.length);
    for (const row of all) expect(row).toMatchObject({ state: 'MERGED', title: 'Edited' });
  });

  it('orders the events of one second by what cannot have happened', async () => {
    await deliver('edited', { number: 1, pr: { title: 'Edited' } });
    await deliver('opened', { number: 1 });
    await deliver('closed', { number: 2, pr: MERGED });
    await deliver('synchronize', { number: 2 });
    await deliver('closed', { number: 3, pr: CLOSED });
    await deliver('edited', { number: 3 });
    expect(await rows()).toMatchObject([
      { number: 1, title: 'Edited' },
      { number: 2, state: 'MERGED' },
      { number: 3, state: 'CLOSED' },
    ]);
  });

  it('does a repeated delivery once', async () => {
    const id = await store('opened');
    await expect(run(id)).resolves.toBe('DONE');
    const before = await onlyRow();
    await expect(run(id)).resolves.toBe('SKIPPED');
    expect(await onlyRow()).toEqual(before);
  });

  it('applies once when an attempt fails after the record was written', async () => {
    failOnceBeforeDone();
    const id = await store('opened', { fullName: 'acme/renamed' });
    await expect(run(id)).rejects.toThrow('unreachable');
    const written = await onlyRow();
    await expect(run(id, 2)).resolves.toBe('DONE');
    expect(await onlyRow()).toEqual(written);
    await expect(stand.prisma.projectRepo.findFirstOrThrow()).resolves.toMatchObject({
      fullName: 'acme/renamed',
    });
  });

  it('does not write an event again when its retry comes after another of the same second', async () => {
    failOnceBeforeDone();
    const first = await store('edited', { fullName: 'acme/first', pr: { title: 'First' } });
    await expect(run(first)).rejects.toThrow('unreachable');
    const second = { fullName: 'acme/second', pr: { title: 'Second' } };
    await expect(deliver('edited', second)).resolves.toBe('DONE');
    await expect(run(first, 2)).resolves.toBe('DONE');
    expect(await onlyRow()).toMatchObject({ title: 'Second' });
    // The repository's name is part of the same step.
    await expect(stand.prisma.projectRepo.findFirstOrThrow()).resolves.toMatchObject({
      fullName: 'acme/second',
    });
  });

  it('writes a marked event again when it is newer than a record made after a reconnect', async () => {
    failOnceBeforeDone();
    const merged = await store('closed', { at: 3, pr: MERGED });
    await expect(run(merged)).rejects.toThrow('unreachable');
    // The record goes with its connection, and an older event makes it anew.
    await stand.prisma.projectRepo.deleteMany();
    await connectRepository(stand.prisma, projects[0]!);
    await deliver('edited', { at: 2 });
    expect(await onlyRow()).toMatchObject({ state: 'OPEN' });
    await expect(run(merged, 2)).resolves.toBe('DONE');
    expect(await onlyRow()).toMatchObject({ state: 'MERGED' });
  });

  it('keeps one row when two deliveries of a new pull request run at once', async () => {
    const ids = [await store('opened'), await store('edited', { at: 2, pr: { title: 'Edited' } })];
    await expect(Promise.all(ids.map((id) => run(id)))).resolves.toEqual(['DONE', 'DONE']);
    expect(await onlyRow()).toMatchObject({ title: 'Edited' });
  });

  it('compares with the record as a concurrent event left it', async () => {
    await deliver('opened');
    const { id } = await onlyRow();
    const result = await overtaken(
      (tx) =>
        tx.pullRequest.update({
          where: { id },
          data: { state: 'MERGED', githubUpdatedAt: new Date('2026-01-01T00:00:03Z') },
        }),
      await store('edited', { at: 2 }),
    );
    expect(result).toBe('DONE');
    // Compared with the row read before that commit, the older event would open it again.
    expect(await onlyRow()).toMatchObject({ state: 'MERGED' });
  });

  it('needs both the repository and the installation of the connection', async () => {
    await expect(deliver('opened', { repoId: 5 })).resolves.toBe('IGNORED');
    await expect(deliver('opened', { installationId: 2 })).resolves.toBe('IGNORED');
    expect(await rows()).toEqual([]);
  });

  it('ignores an event overtaken by a disconnect and leaves no row', async () => {
    await deliver('opened');
    const id = await store('edited', { at: 2 });
    const result = await overtaken((tx) => tx.projectRepo.deleteMany(), id);
    expect(result).toBe('IGNORED');
    expect(await rows()).toEqual([]);
    await expect(
      stand.prisma.githubDelivery.findUniqueOrThrow({ where: { deliveryId: id } }),
    ).resolves.toMatchObject({ status: 'IGNORED', lastError: null });
  });

  it('finds the new connection when a reconnect finished while the event waited', async () => {
    const id = await store('opened');
    const result = await overtaken(async (tx) => {
      await tx.projectRepo.deleteMany();
      await connectRepository(tx, projects[1]!);
    }, id);
    expect(result).toBe('DONE');
    const { id: projectRepoId } = await stand.prisma.projectRepo.findFirstOrThrow();
    expect(await onlyRow()).toMatchObject({ projectRepoId });
  });

  it('gives an event to the project connected when it is processed', async () => {
    await deliver('opened');
    const late = await store('edited', { at: 2, pr: { title: 'Edited' } });
    await stand.prisma.projectRepo.deleteMany();
    const { id } = await connectRepository(stand.prisma, projects[1]!);
    await expect(run(late)).resolves.toBe('DONE');
    // The first project's record went with its connection.
    expect(await onlyRow()).toMatchObject({ projectRepoId: id, title: 'Edited' });
  });

  it('follows a rename of the repository, but not back with an older event', async () => {
    const name = async () => (await stand.prisma.projectRepo.findFirstOrThrow()).fullName;
    await deliver('opened', { at: 2, fullName: 'acme/renamed' });
    expect(await name()).toBe('acme/renamed');
    await deliver('edited', { at: 1, fullName: 'acme/before' });
    expect(await name()).toBe('acme/renamed');
    // Nor with an older event of another pull request, which has no record to be older than.
    await deliver('opened', { at: 1, number: 3, fullName: 'acme/before' });
    expect(await name()).toBe('acme/renamed');
  });

  it('compares the name with what a concurrent event left', async () => {
    const id = await store('opened', { at: 2, fullName: 'acme/older' });
    const result = await overtaken(
      (tx) =>
        tx.projectRepo.updateMany({
          data: { fullName: 'acme/newer', githubUpdatedAt: new Date('2026-01-01T00:00:03Z') },
        }),
      id,
    );
    expect(result).toBe('DONE');
    await expect(stand.prisma.projectRepo.findFirstOrThrow()).resolves.toMatchObject({
      fullName: 'acme/newer',
    });
  });

  it('takes a rename from the second in which the repository was connected', async () => {
    await stand.prisma.projectRepo.deleteMany();
    // As the api connects one: the time comes from the column's default.
    const { githubUpdatedAt } = await connectRepository(stand.prisma, projects[0]!, {});
    expect(githubUpdatedAt.getMilliseconds()).toBe(0);
    await deliver('edited', {
      fullName: 'acme/renamed',
      pr: { updated_at: githubUpdatedAt.toISOString() },
    });
    await expect(stand.prisma.projectRepo.findFirstOrThrow()).resolves.toMatchObject({
      fullName: 'acme/renamed',
    });
  });
});
