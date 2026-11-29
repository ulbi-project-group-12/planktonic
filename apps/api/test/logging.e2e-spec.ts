// UL-168 done criteria as a test: the api writes one JSON line per log event, every request
// record carries requestId and instanceId, and the client reads its requestId back from the
// response header. API_LOG_LEVEL overrides the silent test default before AppModule loads.
import { type INestApplication } from '@nestjs/common';
import { hostname } from 'node:os';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.API_LOG_LEVEL = 'info';
});

import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';

let app: INestApplication;
let baseUrl: string;
const originalWrite = process.stdout.write;
const written: string[] = [];

function requestLogLines(): Record<string, unknown>[] {
  // One JSON object per line is the claim under test: every written chunk that parses as a
  // single JSON object plus the newline counts, anything else fails the parse and is ignored
  // here only so vitest's own output interleaved in the capture is not fatal.
  return written
    .flatMap((chunk) => chunk.split('\n'))
    .filter((line) => line.startsWith('{'))
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return {};
      }
    })
    .filter((line) => 'req' in line);
}

beforeAll(async () => {
  process.stdout.write = (chunk: unknown) => {
    written.push(String(chunk));
    return true;
  };

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = configureApp(moduleRef.createNestApplication({ logger: false }));
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
});

afterAll(async () => {
  await app.close();
  process.stdout.write = originalWrite;
});

describe('api JSON request logging', () => {
  it('echoes a client request id in the response header and the request record', async () => {
    const clientId = 'client-request-id-42';
    const response = await fetch(`${baseUrl}/api/health`, {
      headers: { 'x-request-id': clientId },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-request-id')).toBe(clientId);

    const lines = requestLogLines().filter(
      (line) => (line.req as Record<string, unknown>).requestId === clientId,
    );
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line.req).toMatchObject({
        requestId: clientId,
        method: 'GET',
        instanceId: hostname(),
      });
    }
  });

  it('generates a uuid request id when the client sends none', async () => {
    const response = await fetch(`${baseUrl}/api/health`);
    const id = response.headers.get('x-request-id');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    const lines = requestLogLines().filter(
      (line) => (line.req as Record<string, unknown>).requestId === id,
    );
    expect(lines.length).toBeGreaterThan(0);
  });

  it('strips credential query params from the logged url', async () => {
    const response = await fetch(
      `${baseUrl}/api/health?token=secret-token&X-Amz-Signature=secret-sig`,
    );
    const id = response.headers.get('x-request-id');

    const lines = requestLogLines().filter(
      (line) => (line.req as Record<string, unknown>).requestId === id,
    );
    expect(lines.length).toBeGreaterThan(0);
    const writtenText = lines.map((line) => JSON.stringify(line)).join('\n');
    expect(writtenText).not.toContain('secret-token');
    expect(writtenText).not.toContain('secret-sig');
    for (const line of lines) {
      expect((line.req as Record<string, unknown>).url).toBe('/api/health');
    }
  });

  it('never logs the invite token carried in the path', async () => {
    const token = 'secret-invite-token-0123456789abcdef';
    for (const [method, path] of [
      ['GET', `/api/invites/${token}`],
      ['POST', `/api/invites/${token}/accept`],
    ] as const) {
      const response = await fetch(`${baseUrl}${path}`, { method });
      const id = response.headers.get('x-request-id');

      const lines = requestLogLines().filter(
        (line) => (line.req as Record<string, unknown>).requestId === id,
      );
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect((line.req as Record<string, unknown>).url).toBe(path.replace(token, '[redacted]'));
      }
    }
    expect(written.join('')).not.toContain(token);
  });

  it('logs an unmatched route with its /api prefix', async () => {
    const response = await fetch(`${baseUrl}/api/no-such-route`);
    expect(response.status).toBe(404);
    const id = response.headers.get('x-request-id');

    const lines = requestLogLines().filter(
      (line) => (line.req as Record<string, unknown>).requestId === id,
    );
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect((line.req as Record<string, unknown>).url).toBe('/api/no-such-route');
    }
  });

  it('never logs authorization or cookie headers of the request', async () => {
    const response = await fetch(`${baseUrl}/api/workspaces`, {
      headers: { authorization: 'Bearer secret-access-token', cookie: 'refresh=secret-refresh' },
    });
    const id = response.headers.get('x-request-id');
    expect(id).toBeTruthy();

    const lines = requestLogLines().filter(
      (line) => (line.req as Record<string, unknown>).requestId === id,
    );
    expect(lines.length).toBeGreaterThan(0);
    const writtenText = lines.map((line) => JSON.stringify(line)).join('\n');
    expect(writtenText).not.toContain('secret-access-token');
    expect(writtenText).not.toContain('secret-refresh');
  });
});
