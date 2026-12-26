// The record of a pull request on real Postgres (UL-322): whatever the order, the repeats and the
// timing of the deliveries, one row in the right state; and only for the project the repository is
// connected to at that moment. Deliveries are stored as the route stores them and given to the
// worker's processor directly, so each test decides the order.
import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../src/core/prisma/prisma.service.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { GithubDeliveryRepository } from '../../src/modules/github/github-delivery.repository.js';
import type { GithubWebhookJob } from '../../src/modules/github/github-delivery.service.js';
import type { GithubEventRouter } from '../../src/modules/github/github-event-router.js';
import {
  type GithubDeliveryResult,
  GithubWebhookProcessor,
} from '../../src/modules/github/github-webhook.processor.js';
import { PullRequestEventsHandler } from '../../src/modules/github/pull-requests/pull-request-events.handler.js';
import { PullRequestsRepository } from '../../src/modules/github/pull-requests/pull-requests.repository.js';
import { fixtureBody } from '../fixtures/github-webhooks/send.js';
import { waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

// The ids of the fixtures.
const REPO = 186853002;
const INSTALLATION = 1;

let repository: PullRequestsRepository;
let processor: GithubWebhookProcessor;
let projects: string[];

beforeEach(async () => {
  const prisma = stand.apps[0]!.get(PrismaService);
  repository = new PullRequestsRepository(prisma);
  const handler = new PullRequestEventsHandler(repository);
  processor = new GithubWebhookProcessor(new GithubDeliveryRepository(prisma), {
    handlersFor: () => [handler],
  } as unknown as GithubEventRouter);

  await stand.prisma.githubInstallation.createMany({
    data: [INSTALLATION, 2].map((id) => ({
      id,
      accountId: 1000 + id,
      accountLogin: `acme-${String(id)}`,
      accountType: 'Organization',
    })),
  });
  const slug = `it-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const workspace = await stand.prisma.workspace.create({ data: { name: slug, slug } });
  projects = [];
  for (const key of ['WEB', 'APP']) {
    const { id } = await stand.prisma.project.create({
      data: { workspaceId: workspace.id, key, name: key },
    });
    projects.push(id);
  }
  await connect(stand.prisma, projects[0]!);
});

function connect(db: Prisma.TransactionClient, projectId: string) {
  return db.projectRepo.create({
    data: {
      projectId,
      installationId: INSTALLATION,
      repoId: REPO,
      fullName: 'Codertocat/Hello-World',
      isPrivate: false,
      // Before the events of these tests.
      githubUpdatedAt: new Date('2025-01-01T00:00:00Z'),
    },
  });
}

interface Change {
  /** The second of `updated_at`. */
  at?: number;
  number?: number;
  repoId?: number;
  installationId?: number;
  fullName?: string;
  /** Fields of `pull_request`. */
  pr?: Record<string, unknown>;
}

/** Stores a delivery made from the `opened` fixture and returns its id. */
async function store(action: string, change: Change = {}): Promise<string> {
  const payload = JSON.parse(fixtureBody('pull-request-opened').toString('utf8')) as {
    action: string;
    repository: Record<string, unknown>;
    pull_request: Record<string, unknown>;
  };
  payload.action = action;
  payload.repository.id = change.repoId ?? REPO;
  if (change.fullName) payload.repository.full_name = change.fullName;
  Object.assign(payload.pull_request, {
    number: change.number ?? 2,
    updated_at: `2026-01-01T00:00:0${String(change.at ?? 1)}Z`,
    ...change.pr,
  });
  const deliveryId = randomUUID();
  await stand.prisma.githubDelivery.create({
    data: {
      deliveryId,
      event: 'pull_request',
      action,
      installationId: change.installationId ?? INSTALLATION,
      payload: payload as unknown as Prisma.InputJsonValue,
    },
  });
  return deliveryId;
}

function run(deliveryId: string, attempt = 1): Promise<GithubDeliveryResult> {
  return processor.process({
    data: { deliveryId, event: 'pull_request' },
    attemptsMade: attempt - 1,
    opts: { attempts: 5 },
  } as unknown as Job<GithubWebhookJob>);
}

const deliver = async (action: string, change?: Change) => run(await store(action, change));
const rows = () => stand.prisma.pullRequest.findMany({ orderBy: { number: 'asc' } });

async function onlyRow() {
  const all = await rows();
  expect(all).toHaveLength(1);
  return all[0]!;
}

const MERGED = { state: 'closed', merged: true };
const CLOSED = { state: 'closed', merged: false };

/** Holds `write` uncommitted until the delivery waits for it, then commits. */
async function overtaken(
  write: (tx: Prisma.TransactionClient) => Promise<unknown>,
  deliveryId: string,
): Promise<GithubDeliveryResult> {
  const { result } = await stand.prisma.$transaction(
    async (tx) => {
      const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await write(tx);
      const pending = run(deliveryId);
      pending.catch(() => undefined);
      await waitFor(async () => {
        if ((await waitingOn(stand.prisma, holder!.pid)) === null) {
          throw new Error('The delivery does not wait for the held row yet');
        }
      });
      return { result: pending };
    },
    { timeout: LOCK_HOLD_TIMEOUT_MS },
  );
  return result;
}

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
    vi.spyOn(repository, 'refreshRepository').mockRejectedValueOnce(new Error('Private title'));
    const id = await store('opened', { fullName: 'acme/renamed' });
    await expect(run(id)).rejects.toThrow('Pull request event not saved: Error');
    const written = await onlyRow();
    await expect(run(id, 2)).resolves.toBe('DONE');
    expect(await onlyRow()).toEqual(written);
    // What the first attempt did not get to is done by the second.
    await expect(stand.prisma.projectRepo.findFirstOrThrow()).resolves.toMatchObject({
      fullName: 'acme/renamed',
    });
  });

  it('does not write an event again when its retry comes after another of the same second', async () => {
    vi.spyOn(repository, 'refreshRepository').mockRejectedValueOnce(new Error('unreachable'));
    const first = await store('edited', { pr: { title: 'First' } });
    await expect(run(first)).rejects.toThrow('Pull request event not saved');
    await expect(deliver('edited', { pr: { title: 'Second' } })).resolves.toBe('DONE');
    await expect(run(first, 2)).resolves.toBe('DONE');
    expect(await onlyRow()).toMatchObject({ title: 'Second' });
  });

  it('writes a marked event again when it is newer than a record made after a reconnect', async () => {
    vi.spyOn(repository, 'refreshRepository').mockRejectedValueOnce(new Error('unreachable'));
    const merged = await store('closed', { at: 3, pr: MERGED });
    await expect(run(merged)).rejects.toThrow('Pull request event not saved');
    // The record goes with its connection, and an older event makes it anew.
    await stand.prisma.projectRepo.deleteMany();
    await connect(stand.prisma, projects[0]!);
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
      await connect(tx, projects[1]!);
    }, id);
    expect(result).toBe('DONE');
    const { id: projectRepoId } = await stand.prisma.projectRepo.findFirstOrThrow();
    expect(await onlyRow()).toMatchObject({ projectRepoId });
  });

  it('gives an event to the project connected when it is processed', async () => {
    await deliver('opened');
    const late = await store('edited', { at: 2, pr: { title: 'Edited' } });
    await stand.prisma.projectRepo.deleteMany();
    const { id } = await connect(stand.prisma, projects[1]!);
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

  it('keeps the name of the newer event when the older one writes it last', async () => {
    await deliver('opened', { at: 1 });
    const { id } = await stand.prisma.projectRepo.findFirstOrThrow();
    const write = (second: number, fullName: string) =>
      repository.refreshRepository(id, {
        fullName,
        isPrivate: false,
        at: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
      });
    await write(3, 'acme/newer');
    await write(2, 'acme/older');
    await expect(stand.prisma.projectRepo.findFirstOrThrow()).resolves.toMatchObject({
      fullName: 'acme/newer',
    });
  });
});
