// GitHub webhook intake on real Postgres and Redis (UL-318): a signed delivery is stored in
// github_deliveries and queued as `gh-<deliveryId>` on `github.webhook`; a redelivery, also two at
// once, adds neither a row nor a job; an unsigned one stores nothing. No worker runs here, so
// every job stays waiting. The App's variables are set before AppModule loads; the key is
// generated, never a real one.
import { createHmac } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INSTANCE_ID } from '../../src/core/instance/instance-id.provider.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { GITHUB_EVENT_STEPS } from '../../src/modules/github/github-events.js';
import { githubWebhookJobId } from '../../src/modules/github/github-delivery.service.js';
import { WorkerModule } from '../../src/worker.module.js';
import { fixtureBody } from '../fixtures/github-webhooks/send.js';
import { caseTimeout } from './support/wait.js';
import { useStand } from './support/stand.js';

const SECRET = await vi.hoisted(async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const secret = 'int-webhook-secret-5e18-0123456789abcdef';
  process.env.GITHUB_APP_ID = '424242';
  process.env.GITHUB_APP_WEBHOOK_SECRET = secret;
  process.env.GITHUB_APP_PRIVATE_KEY = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  }).privateKey;
  return secret;
});

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const DELIVERY_ID = '72d3162e-cc78-11e3-81ab-4c9367dc0958';
const BODY = JSON.stringify({ action: 'opened', number: 7, installation: { id: 31337 } });

function sign(body: string): string {
  return `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
}

async function deliver(
  body = BODY,
  signature: string | null = sign(body),
  deliveryId = DELIVERY_ID,
  event = 'pull_request',
): Promise<number> {
  const response = await fetch(`${await stand.apps[0]!.getUrl()}/api/github/webhooks`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': deliveryId,
      ...(signature === null ? {} : { 'x-hub-signature-256': signature }),
    },
    body,
  });
  return response.status;
}

function queue(): Queue {
  return stand.apps[0]!.get<Queue>(getQueueToken(QUEUES.githubWebhook));
}

async function jobCount(): Promise<number> {
  const counts = await queue().getJobCounts();
  return Object.values(counts).reduce((sum, count) => sum + count, 0);
}

describe('POST /api/github/webhooks on the stand (UL-318)', () => {
  it('stores a signed delivery and queues it once', async () => {
    expect(await deliver()).toBe(202);

    const row = await stand.prisma.githubDelivery.findUniqueOrThrow({
      where: { deliveryId: DELIVERY_ID },
    });
    expect(row).toMatchObject({
      event: 'pull_request',
      action: 'opened',
      installationId: 31337n,
      status: 'PENDING',
      payload: JSON.parse(BODY) as unknown,
    });
    const job = await queue().getJob(githubWebhookJobId(DELIVERY_ID));
    expect(job?.data).toEqual({
      deliveryId: DELIVERY_ID,
      event: 'pull_request',
      steps: GITHUB_EVENT_STEPS,
    });
    expect(await job?.getState()).toBe('waiting');
    expect(await jobCount()).toBe(1);
  });

  it('answers a redelivery with 200 and adds no row and no job', async () => {
    expect(await deliver()).toBe(202);
    expect(await deliver()).toBe(200);

    expect(await stand.prisma.githubDelivery.count()).toBe(1);
    expect(await jobCount()).toBe(1);
  });

  it('keeps two concurrent deliveries of one id to one row and one job', async () => {
    const statuses = await Promise.all([deliver(), deliver()]);

    expect(statuses.sort()).toEqual([200, 202]);
    expect(await stand.prisma.githubDelivery.count()).toBe(1);
    expect(await jobCount()).toBe(1);
  });

  it('does not queue a redelivery of a processed delivery', async () => {
    expect(await deliver()).toBe(202);
    await queue().obliterate({ force: true });
    await stand.prisma.githubDelivery.update({
      where: { deliveryId: DELIVERY_ID },
      data: { status: 'DONE', processedAt: new Date() },
    });

    expect(await deliver()).toBe(200);
    expect(await jobCount()).toBe(0);
  });

  it('stores and queues nothing for a delivery with a wrong or no signature', async () => {
    expect(await deliver(BODY, sign('{"action":"closed"}'))).toBe(401);
    expect(await deliver(BODY, null)).toBe(401);

    expect(await stand.prisma.githubDelivery.count()).toBe(0);
    expect(await jobCount()).toBe(0);
  });
});

const workers: TestingModule[] = [];

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.close();
});

/** The worker process, as worker.ts starts it minus the pino logger (queue.int-spec.ts). */
async function startWorker(): Promise<void> {
  const moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
    .overrideProvider(INSTANCE_ID)
    .useValue('test-worker-1')
    .compile();
  workers.push(moduleRef);
  await moduleRef.init();
}

async function statusOf(deliveryId: string): Promise<string | undefined> {
  const row = await stand.prisma.githubDelivery.findUnique({ where: { deliveryId } });
  return row?.status;
}

/** Connects a project to the repository of the fixtures. */
async function connectFixtureRepository(): Promise<string> {
  await stand.prisma.githubInstallation.create({
    data: { id: 1, accountId: 1001, accountLogin: 'acme', accountType: 'Organization' },
  });
  const workspace = await stand.prisma.workspace.create({
    data: { name: 'it-deliveries', slug: 'it-deliveries' },
  });
  const project = await stand.prisma.project.create({
    data: { workspaceId: workspace.id, key: 'WEB', name: 'WEB' },
  });
  const { id } = await stand.prisma.projectRepo.create({
    data: {
      projectId: project.id,
      installationId: 1,
      repoId: 186853002,
      fullName: 'Codertocat/Hello-World',
      isPrivate: false,
    },
  });
  return id;
}

describe('github.webhook worker on the stand (UL-319)', () => {
  it(
    'settles a listed event DONE and an unlisted one IGNORED, one attempt each',
    async () => {
      const ignoredId = '0b989ba4-242f-11e5-81e1-c7b6ca3f48d1';
      const issues = JSON.stringify({ action: 'opened', issue: { number: 1 } });
      const opened = fixtureBody('pull-request-opened').toString('utf8');
      const projectRepoId = await connectFixtureRepository();
      expect(await deliver(opened)).toBe(202);
      expect(await deliver(issues, sign(issues), ignoredId, 'issues')).toBe(202);

      await startWorker();

      await expect.poll(() => statusOf(DELIVERY_ID), { timeout: 10_000 }).toBe('DONE');
      await expect.poll(() => statusOf(ignoredId), { timeout: 10_000 }).toBe('IGNORED');
      const rows = await stand.prisma.githubDelivery.findMany({ orderBy: { deliveryId: 'asc' } });
      for (const row of rows) {
        expect(row.attempts).toBe(1);
        expect(row.lastError).toBeNull();
        expect(row.processedAt).toBeInstanceOf(Date);
      }
      // The worker's own module found the handler, and the handler wrote the record (UL-322).
      const records = await stand.prisma.pullRequest.findMany();
      expect(records).toMatchObject([{ projectRepoId, number: 2, state: 'OPEN' }]);
      // And those of the other two events (UL-323).
      const suite = fixtureBody('check-suite-completed').toString('utf8');
      const review = fixtureBody('pull-request-review-submitted')
        .toString('utf8')
        .replace('"state": "commented"', '"state": "approved"');
      const suiteId = '1b989ba4-242f-11e5-81e1-c7b6ca3f48d1';
      const reviewId = '2b989ba4-242f-11e5-81e1-c7b6ca3f48d1';
      expect(await deliver(suite, sign(suite), suiteId, 'check_suite')).toBe(202);
      expect(await deliver(review, sign(review), reviewId, 'pull_request_review')).toBe(202);
      for (const id of [suiteId, reviewId]) {
        await expect.poll(() => statusOf(id), { timeout: 10_000 }).toBe('DONE');
      }
      await expect(stand.prisma.pullRequest.findFirstOrThrow()).resolves.toMatchObject({
        ciState: 'SUCCESS',
        reviewState: 'APPROVED',
      });
      // A redelivery of a settled delivery stays a duplicate.
      expect(await deliver(opened)).toBe(200);
    },
    caseTimeout(4),
  );
});
