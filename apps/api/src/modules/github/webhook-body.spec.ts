// UL-322: what is refused before the body, and that the places for bodies are given back. A bare
// HTTP server stands in for the api and reads the body only when the guard lets the request pass;
// the same guard inside the api: test/github-webhook.e2e-spec.ts.
import { createServer, request as httpRequest, type ClientRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpException, Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { guardWebhookBody, WEBHOOK_BODY_LIMIT } from './webhook-body.js';

const PATH = '/api/github/webhooks';
const SIGNED = {
  'content-type': 'application/json',
  'x-hub-signature-256': `sha256=${'a'.repeat(64)}`,
};

let server: Server;
let enabled: boolean;
/** How long the api works after it has the body. */
let workMs: number;
let warnings: unknown[];
const clients: ClientRequest[] = [];

async function listen(options: { maxBodies?: number; timeoutMs?: number } = {}) {
  const guard = guardWebhookBody({ path: PATH, enabled: () => enabled, ...options });
  server = createServer((request, response) => {
    guard(request, response, (error) => {
      if (error instanceof HttpException) {
        response.writeHead(error.getStatus()).end();
        return;
      }
      request.on('error', () => undefined);
      request.on('end', () => setTimeout(() => response.writeHead(202).end(), workMs)).resume();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
}

beforeEach(() => {
  enabled = true;
  workMs = 0;
  warnings = [];
  vi.spyOn(Logger.prototype, 'warn').mockImplementation((line: unknown) => {
    warnings.push(line);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) client.destroy();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

/** Sends the headers and no body; `status` is the answer, or `closed` without one. */
function open(headers: Record<string, string | number> = {}, method = 'POST', path = PATH) {
  const { port } = server.address() as AddressInfo;
  const client = httpRequest({ port, host: '127.0.0.1', method, path, headers });
  clients.push(client);
  const status = new Promise<number | 'closed'>((resolve) => {
    client.on('response', (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    client.on('error', () => {
      resolve('closed');
    });
  });
  client.flushHeaders();
  return { client, status };
}

const complete = () => {
  const { client, status } = open({ ...SIGNED, 'content-length': 2 });
  client.end('{}');
  return status;
};

describe('guardWebhookBody', () => {
  it.each<[string, number, Record<string, string | number>]>([
    ['no signature', 401, { 'content-type': 'application/json' }],
    ['a malformed signature', 401, { ...SIGNED, 'x-hub-signature-256': 'sha256=abc' }],
    ['another content type', 415, { ...SIGNED, 'content-type': 'text/plain' }],
    ['a length above the limit', 413, { ...SIGNED, 'content-length': WEBHOOK_BODY_LIMIT + 1 }],
  ])('refuses %s with %i before any of the body arrives', async (_label, expected, headers) => {
    await listen();
    // The body is announced and never sent, so an answer means nobody waited for it.
    await expect(open({ 'content-length': 100, ...headers }).status).resolves.toBe(expected);
  });

  it('refuses with 503 before the body when there is no GitHub App', async () => {
    await listen();
    enabled = false;
    await expect(open({ ...SIGNED, 'content-length': 100 }).status).resolves.toBe(503);
  });

  it('refuses a body above the cap, says so, and gives the place back after an abort', async () => {
    await listen({ maxBodies: 1 });
    const slow = open({ ...SIGNED, 'content-length': 100 });
    await vi.waitFor(async () => {
      await expect(open({ ...SIGNED, 'content-length': 100 }).status).resolves.toBe(503);
    });
    expect(warnings.at(-1)).toBe('GitHub webhook refused: 1 bodies are held already');

    slow.client.destroy();
    await vi.waitFor(async () => {
      await expect(complete()).resolves.toBe(202);
    });
    // Given back once, not twice: the cap still holds.
    open({ ...SIGNED, 'content-length': 100 });
    await vi.waitFor(async () => {
      await expect(open({ ...SIGNED, 'content-length': 100 }).status).resolves.toBe(503);
    });
  });

  it('gives the place back after an answer', async () => {
    await listen({ maxBodies: 1 });
    for (let index = 0; index < 3; index += 1) {
      await vi.waitFor(async () => {
        await expect(complete()).resolves.toBe(202);
      });
    }
  });

  it('cuts off a sender that takes too long, and gives its place back', async () => {
    await listen({ maxBodies: 1, timeoutMs: 50 });
    await expect(open({ ...SIGNED, 'content-length': 100 }).status).resolves.toBe('closed');
    await vi.waitFor(async () => {
      await expect(complete()).resolves.toBe(202);
    });
  });

  it('limits the time of the sender only, not the work after the body', async () => {
    await listen({ timeoutMs: 50 });
    workMs = 150;
    await expect(complete()).resolves.toBe(202);
  });

  it('lets every other route and method pass', async () => {
    await listen({ maxBodies: 0 });
    for (const [method, path] of [
      ['POST', '/api/auth/login'],
      ['GET', PATH],
    ] as const) {
      const { client, status } = open({}, method, path);
      client.end();
      await expect(status).resolves.toBe(202);
    }
  });
});
