// UL-317 done criteria on the whole AppModule: a signed GitHub delivery gets 2xx with no session,
// anything unsigned, wrongly signed or changed in transit gets 401 and reaches nothing behind the
// route, and the signature header never reaches the logs. The delivery store (UL-318) is replaced
// by a recorder here: this file runs without a database; the real store has its own specs. The App's variables are set before AppModule loads (ConfigModule
// validates them then); the key is generated here, never a real one.
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DeliveryOutcome,
  IncomingDelivery,
} from '../src/modules/github/github-delivery.service.js';

const SECRET = vi.hoisted(() => {
  const secret = 'e2e-webhook-secret-5e18-0123456789abcdef';
  process.env.API_LOG_LEVEL = 'debug';
  process.env.GITHUB_APP_ID = '424242';
  process.env.GITHUB_APP_WEBHOOK_SECRET = secret;
  return secret;
});

let app: INestApplication;
const received: IncomingDelivery[] = [];
const recorder = {
  receive: (delivery: IncomingDelivery): Promise<DeliveryOutcome> => {
    const seen = received.some(({ deliveryId }) => deliveryId === delivery.deliveryId);
    received.push(delivery);
    return Promise.resolve(seen ? 'duplicate' : 'queued');
  },
};
let url: string;
const originalWrite = process.stdout.write;
const written: string[] = [];

beforeAll(async () => {
  process.env.GITHUB_APP_PRIVATE_KEY = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  }).privateKey;
  process.stdout.write = (chunk: unknown) => {
    written.push(String(chunk));
    return true;
  };
  const { AppModule } = await import('../src/app.module.js');
  const { configureApp } = await import('../src/app.setup.js');
  const { GithubDeliveryService } =
    await import('../src/modules/github/github-delivery.service.js');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(GithubDeliveryService)
    .useValue(recorder)
    .compile();
  // As main.ts creates the app: the raw body is kept for the signature check.
  app = configureApp(moduleRef.createNestApplication({ logger: false, rawBody: true }));
  await app.listen(0, '127.0.0.1');
  url = `${await app.getUrl()}/api/github/webhooks`;
}, 60_000);

afterAll(async () => {
  await app.close();
  process.stdout.write = originalWrite;
});

// Extra spaces on purpose: a server that re-serialized the JSON would compute another signature.
const BODY = '{"action":"opened",  "number":7, "zen":"Keep it logically awesome."}';

function sign(body: string, secret = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function deliver(body: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-github-delivery': '72d3162e-cc78-11e3-81ab-4c9367dc0958',
      'user-agent': 'GitHub-Hookshot/unit',
      ...headers,
    },
    body,
  });
}

beforeEach(() => {
  received.length = 0;
});

describe('POST /api/github/webhooks', () => {
  it('accepts a delivery signed with the webhook secret, without any session', async () => {
    const response = await deliver(BODY, { 'x-hub-signature-256': sign(BODY) });
    expect(response.status).toBe(202);
    expect(received).toEqual([
      {
        deliveryId: '72d3162e-cc78-11e3-81ab-4c9367dc0958',
        event: 'pull_request',
        payload: JSON.parse(BODY) as unknown,
      },
    ]);
  });

  it('answers 200 to a redelivery the store reports as a duplicate (UL-318)', async () => {
    const headers = { 'x-hub-signature-256': sign(BODY) };
    expect((await deliver(BODY, headers)).status).toBe(202);
    expect((await deliver(BODY, headers)).status).toBe(200);
  });

  it.each([
    ['no signature', {}],
    [
      'a wrong signature',
      { 'x-hub-signature-256': sign(BODY, 'another-secret-of-the-same-length-000') },
    ],
    ['a malformed signature', { 'x-hub-signature-256': 'sha256=not-hex' }],
    ['only the SHA-1 header', { 'x-hub-signature': `sha1=${'0'.repeat(40)}` }],
  ])('answers 401 to %s', async (_label, headers: Record<string, string>) => {
    const response = await deliver(BODY, headers);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: 'auth.unauthorized' });
    expect(received).toEqual([]);
  });

  it('answers 401 when the body changed after signing', async () => {
    const changed = BODY.replace('"number":7', '"number":8');
    const response = await deliver(changed, { 'x-hub-signature-256': sign(BODY) });
    expect(response.status).toBe(401);
    expect(received).toEqual([]);
  });

  it('answers 400 to a signed request without the delivery headers', async () => {
    const response = await deliver(BODY, {
      'x-hub-signature-256': sign(BODY),
      'x-github-delivery': '',
    });
    expect(response.status).toBe(400);
    expect(received).toEqual([]);
  });

  describe('the size of the body (UL-322)', () => {
    /** A delivery of exactly `size` bytes. */
    const sized = (size: number) => {
      const empty = '{"action":"opened","filler":""}';
      return empty.replace('""', `"${'x'.repeat(size - empty.length)}"`);
    };
    const signed = (body: string) => ({ 'x-hub-signature-256': sign(body) });
    const MB = 1024 * 1024;

    it('accepts a signed delivery above the limit of the other routes', async () => {
      const body = sized(300 * 1024);
      expect((await deliver(body, signed(body))).status).toBe(202);
      expect(received[0]?.payload).toEqual(JSON.parse(body));
    });

    it('answers 401 to a large body with a wrong signature, without parsing it', async () => {
      const parse = vi.spyOn(JSON, 'parse');
      try {
        const body = sized(300 * 1024);
        expect((await deliver(body, signed(`${body} `))).status).toBe(401);
        expect(parse.mock.calls.filter(([text]) => text.includes('filler'))).toEqual([]);
      } finally {
        parse.mockRestore();
      }
      expect(received).toEqual([]);
    });

    it('answers 413 above 2 MB, even to a signed delivery', async () => {
      const body = sized(2 * MB + 1);
      expect((await deliver(body, signed(body))).status).toBe(413);
      const largest = sized(2 * MB);
      expect((await deliver(largest, signed(largest))).status).toBe(202);
    });

    it('stops at the limit when the length is not announced', async () => {
      const body = sized(2 * MB + 1);
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...signed(body) },
        body: new Blob([body]).stream(),
        duplex: 'half',
      });
      expect(response.status).toBe(413);
    });

    it('answers 401 with an error code before the body when nothing is signed', async () => {
      const response = await deliver(sized(3 * MB));
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ code: 'auth.unauthorized' });
    });

    it('answers 415 to a compressed body', async () => {
      const headers = { ...signed(BODY), 'content-encoding': 'gzip' };
      expect((await deliver(BODY, headers)).status).toBe(415);
    });

    it('answers 400 to a signed body that is not a JSON object', async () => {
      for (const body of ['not json', 'null', '7']) {
        expect((await deliver(body, signed(body))).status).toBe(400);
      }
      expect(received).toEqual([]);
    });

    it('gives every refusal the request id, and one id to a request that passes', async () => {
      const id = 'e2e-webhook-request';
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const big = sized(3 * MB);
        const requests: [number, string, Record<string, string>][] = [
          [401, BODY, {}],
          [413, big, signed(big)],
          [415, BODY, { ...signed(BODY), 'content-encoding': 'gzip' }],
          [202, BODY, signed(BODY)],
        ];
        for (const [status, body, headers] of requests) {
          const response = await deliver(body, { ...headers, 'x-request-id': id });
          expect(response.status).toBe(status);
          expect(response.headers.get('x-request-id')).toBe(id);
        }
        const generated = (await deliver(BODY)).headers.get('x-request-id');
        expect(generated).toMatch(/^[0-9a-f-]{36}$/);
        const refused = warn.mock.calls.map(([line]) => String(line));
        expect(refused.filter((line) => line.startsWith('GitHub webhook refused'))).toEqual([
          expect.stringContaining('with 413'),
          expect.stringContaining('with 415'),
        ]);
      } finally {
        warn.mockRestore();
      }
    });

    /** Sends `body` to a request target exactly as written; `fetch` would tidy it up. */
    function post(target: string, body: string, headers: Record<string, string>) {
      return new Promise<number>((resolve, reject) => {
        const { port } = new URL(url);
        const request = httpRequest(
          {
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: target,
            headers: {
              'content-type': 'application/json',
              'x-github-event': 'pull_request',
              'x-github-delivery': '72d3162e-cc78-11e3-81ab-4c9367dc0958',
              ...headers,
            },
          },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        );
        request.on('error', reject);
        request.end(body);
      });
    }

    it.each([
      '/api/github/webhooks',
      '/api/github/webhooks/',
      '/API/GitHub/Webhooks',
      '/api/github/webhooks?from=github',
      'http://api.test/api/github/webhooks',
    ])('guards %s, which the router sends to the webhook', async (target) => {
      // Only the guard answers 415: without it the controller would say 401 to a body not read.
      const text = { ...signed(BODY), 'content-type': 'text/plain' };
      await expect(post(target, BODY, text)).resolves.toBe(415);
      // And only its parser takes a body above the limit of the other routes.
      const body = sized(300 * 1024);
      await expect(post(target, body, signed(body))).resolves.toBe(202);
    });

    it.each([
      '/api//github/webhooks',
      '//api/github/webhooks',
      '/api/github/webhooks//',
      '/api/github%2Fwebhooks',
      '/api/github/webhook%73',
      '/api/github/./webhooks',
    ])('leaves %s to the router, which knows no such route', async (target) => {
      await expect(post(target, BODY, signed(BODY))).resolves.toBe(404);
      expect(received).toEqual([]);
    });

    it('leaves every other route its JSON parser and its 100 kB', async () => {
      const login = (body: string) =>
        fetch(url.replace('/github/webhooks', '/auth/login'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        });
      const parsed = await login('{"email":"not-an-email","password":7}');
      expect(parsed.status).toBe(400);
      // The schema saw the fields, so the body was parsed.
      expect(await parsed.text()).toContain('"path":"password","code":"validation.invalid_type"');
      expect((await login(sized(101 * 1024))).status).toBe(413);
    });
  });

  it('keeps the signature header out of the logs', async () => {
    const signature = sign(BODY);
    await deliver(BODY, { 'x-hub-signature-256': signature });
    await deliver(BODY, { 'x-hub-signature-256': `${signature.slice(0, -4)}beef` });
    const logs = written.join('');
    expect(logs).toContain('/api/github/webhooks');
    expect(logs).not.toContain(signature.slice('sha256='.length));
    expect(logs).not.toContain(SECRET);
    expect(logs).not.toContain('logically awesome');
  });
});
