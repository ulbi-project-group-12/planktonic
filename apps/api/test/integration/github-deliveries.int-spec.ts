// GitHub webhook intake on real Postgres and Redis (UL-318): a signed delivery is stored in
// github_deliveries and queued as `gh-<deliveryId>` on `github.webhook`; a redelivery, also two at
// once, adds neither a row nor a job; an unsigned one stores nothing. No worker runs here, so
// every job stays waiting. The App's variables are set before AppModule loads; the key is
// generated, never a real one.
import { createHmac } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { githubWebhookJobId } from '../../src/modules/github/github-delivery.service.js';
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
): Promise<number> {
  const response = await fetch(`${await stand.apps[0]!.getUrl()}/api/github/webhooks`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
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
    expect(job?.data).toEqual({ deliveryId: DELIVERY_ID, event: 'pull_request' });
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
      data: { status: 'PROCESSED', processedAt: new Date() },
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
