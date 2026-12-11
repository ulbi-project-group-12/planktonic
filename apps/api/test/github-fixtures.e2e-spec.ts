// UL-320: the shared GitHub delivery fixtures are well-formed, carry nothing private, and each one,
// signed by the local send script, passes the real webhook route (signature over the file's exact
// bytes). The delivery store behind the route is replaced by a recorder, as in
// github-webhook.e2e-spec.ts: this file runs without a database.
import { generateKeyPairSync } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isValidWebhookSignature } from '../src/modules/github/webhook-signature.js';
import { fixtureBody, fixtureIndex, signedDelivery } from './fixtures/github-webhooks/send.js';

const SECRET = vi.hoisted(() => {
  const secret = 'e2e-fixture-secret-5e18-0123456789abcdef';
  process.env.GITHUB_APP_ID = '424242';
  process.env.GITHUB_APP_WEBHOOK_SECRET = secret;
  return secret;
});

const FIXTURES = fixtureIndex();
const NAMES = Object.keys(FIXTURES);

// What each fixture must be: event, action, and for a closed PR whether it was merged.
const EXPECTED: Record<string, { event: string; action: string; merged?: boolean }> = {
  'pull-request-opened': { event: 'pull_request', action: 'opened' },
  'pull-request-edited': { event: 'pull_request', action: 'edited' },
  'pull-request-ready-for-review': { event: 'pull_request', action: 'ready_for_review' },
  'pull-request-review-requested': { event: 'pull_request', action: 'review_requested' },
  'pull-request-closed-merged': { event: 'pull_request', action: 'closed', merged: true },
  'pull-request-closed-unmerged': { event: 'pull_request', action: 'closed', merged: false },
  'pull-request-review-submitted': { event: 'pull_request_review', action: 'submitted' },
  'check-suite-completed': { event: 'check_suite', action: 'completed' },
};

interface Payload {
  action?: unknown;
  installation?: { id?: unknown };
  pull_request?: { merged?: unknown };
}

function payload(name: string): Payload {
  return JSON.parse(fixtureBody(name).toString('utf8')) as Payload;
}

describe('GitHub delivery fixtures', () => {
  it('lists every body file and covers every scenario of UL-320', () => {
    const directory = fileURLToPath(new URL('./fixtures/github-webhooks/', import.meta.url));
    const bodies = readdirSync(directory)
      .filter((file) => file.endsWith('.json') && file !== 'index.json')
      .map((file) => file.replace(/\.json$/, ''));
    expect(bodies.sort()).toEqual([...NAMES].sort());
    expect([...NAMES].sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it('gives each fixture its own delivery GUID', () => {
    const ids = NAMES.map((name) => FIXTURES[name]?.['x-github-delivery']);
    expect(new Set(ids).size).toBe(NAMES.length);
    for (const id of ids)
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it.each(NAMES)('%s matches its name and belongs to an App installation', (name) => {
    const expected = EXPECTED[name];
    const body = payload(name);
    expect(FIXTURES[name]?.['x-github-event']).toBe(expected?.event);
    expect(body.action).toBe(expected?.action);
    expect(typeof body.installation?.id).toBe('number');
    if (expected?.merged !== undefined) expect(body.pull_request?.merged).toBe(expected.merged);
  });

  it.each(NAMES)('%s carries no e-mail address, token or private repository', (name) => {
    const text = fixtureBody(name).toString('utf8');
    const emails = text.match(/[\w.%+-]+@[\w.-]+\.[a-z]{2,}/gi) ?? [];
    expect(emails.filter((email) => !email.endsWith('@example.com'))).toEqual([]);
    expect(text).not.toMatch(/\bgh[pousr]_[A-Za-z0-9]{20,}/);
    expect(text).not.toMatch(/-----BEGIN [A-Z ]*PRIVATE KEY-----/);
    expect(text).not.toContain('"private": true');
  });

  it.each(NAMES)('%s is signed over the exact bytes of its file', (name) => {
    const { headers, body } = signedDelivery(name, SECRET);
    expect(body.equals(fixtureBody(name))).toBe(true);
    expect(isValidWebhookSignature(SECRET, body, headers['x-hub-signature-256'])).toBe(true);
  });
});

describe('fixtures on the webhook route', () => {
  let app: INestApplication;
  let url: string;
  const received: string[] = [];

  beforeAll(async () => {
    process.env.GITHUB_APP_PRIVATE_KEY = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    }).privateKey;
    const { AppModule } = await import('../src/app.module.js');
    const { configureApp } = await import('../src/app.setup.js');
    const { GithubDeliveryService } =
      await import('../src/modules/github/github-delivery.service.js');
    // Record what reaches the delivery store (UL-318) instead of a database.
    const builder = Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(GithubDeliveryService)
      .useValue({
        receive: ({ deliveryId }: { deliveryId: string }) => {
          const seen = received.includes(deliveryId);
          received.push(deliveryId);
          return Promise.resolve(seen ? 'duplicate' : 'queued');
        },
      });
    const moduleRef = await builder.compile();
    app = configureApp(moduleRef.createNestApplication({ logger: false, rawBody: true }));
    await app.listen(0, '127.0.0.1');
    url = `${await app.getUrl()}/api/github/webhooks`;
  }, 60_000);

  afterAll(async () => {
    await app.close();
  });

  it.each(NAMES)('accepts %s signed by the send script, then its redelivery', async (name) => {
    const { headers, body } = signedDelivery(name, SECRET);
    expect((await fetch(url, { method: 'POST', headers, body })).status).toBe(202);
    // The same fixture again is a redelivery: same X-GitHub-Delivery.
    expect((await fetch(url, { method: 'POST', headers, body })).status).toBe(200);
    expect(received.filter((id) => id === headers['x-github-delivery'])).toHaveLength(2);
  });
});
