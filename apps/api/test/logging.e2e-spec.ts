// UL-168 done criteria as a test: the api writes one JSON line per log event, every request
// record carries requestId and instanceId, and the client reads its requestId back from the
// response header. API_LOG_LEVEL overrides the silent test default before AppModule loads.
import { type INestApplication } from '@nestjs/common';
import { hostname } from 'node:os';
import { Test } from '@nestjs/testing';
import { Logger as PinoAppLogger } from 'nestjs-pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.API_LOG_LEVEL = 'info';
});

import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { REDACTED } from '../src/core/logging/request-logging.js';

let app: INestApplication;
let baseUrl: string;
const originalWrite = process.stdout.write;
const written: string[] = [];

/** Every line written to stdout, parsed: one JSON object per line is the claim under test. */
function logLines(): Record<string, unknown>[] {
  return written
    .flatMap((chunk) => chunk.split('\n'))
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function requestLogLines(): Record<string, unknown>[] {
  return logLines().filter((line) => 'req' in line);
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
  it('writes nothing but one JSON object per line, each naming the replica', async () => {
    await fetch(`${baseUrl}/api/workspaces`);
    // A line written outside any request, as the gateway or a Redis error handler would.
    app.get(PinoAppLogger).warn('outside a request', 'LoggingSpec');

    const lines = logLines();
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line.instanceId).toBe(hostname());
      expect(typeof line.level).toBe('number');
    }
    expect(lines.find((line) => line.msg === 'outside a request')).toMatchObject({
      context: 'LoggingSpec',
      instanceId: hostname(),
    });
  });

  it('echoes a client request id in the response header and the request record', async () => {
    const clientId = 'client-request-id-42';
    const response = await fetch(`${baseUrl}/api/workspaces`, {
      headers: { 'x-request-id': clientId },
    });
    expect(response.status).toBe(401);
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
    const response = await fetch(`${baseUrl}/api/workspaces`);
    const id = response.headers.get('x-request-id');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    const lines = requestLogLines().filter(
      (line) => (line.req as Record<string, unknown>).requestId === id,
    );
    expect(lines.length).toBeGreaterThan(0);
  });

  it('strips credential query params from the logged url', async () => {
    const response = await fetch(
      `${baseUrl}/api/workspaces?token=secret-token&X-Amz-Signature=secret-sig`,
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
      expect((line.req as Record<string, unknown>).url).toBe('/api/workspaces');
    }
  });

  it('writes no completion line for the liveness probe but still returns its request id', async () => {
    const response = await fetch(`${baseUrl}/api/health`);
    expect(response.status).toBe(200);
    const id = response.headers.get('x-request-id');
    expect(id).toBeTruthy();

    expect(
      requestLogLines().filter((line) => (line.req as Record<string, unknown>).requestId === id),
    ).toEqual([]);
  });

  it('writes the completion line of a 5xx at error level', async () => {
    // No database in this suite, so readiness answers 503.
    const response = await fetch(`${baseUrl}/api/health/ready`);
    expect(response.status).toBe(503);
    const id = response.headers.get('x-request-id');

    const completion = requestLogLines().find(
      (line) =>
        (line.req as Record<string, unknown>).requestId === id && line.msg === 'request errored',
    );
    expect(completion).toMatchObject({ level: 50, res: { statusCode: 503 } });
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

  it('never logs the invite token sent in the body of the invite routes (UL-477)', async () => {
    const token = 'secret-invite-token-in-body-0123456789';
    for (const path of ['/api/invites/preview', '/api/invites/accept']) {
      const response = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      const id = response.headers.get('x-request-id');

      const lines = requestLogLines().filter(
        (line) => (line.req as Record<string, unknown>).requestId === id,
      );
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        // The route stays readable: nothing in the path needs redacting any more.
        expect((line.req as Record<string, unknown>).url).toBe(path);
      }
    }
    // A guest's sign-in start returns to the bare invite page: its `next` is no credential.
    const start = await fetch(`${baseUrl}/api/auth/github?next=%2Finvite`, { redirect: 'manual' });
    const startId = start.headers.get('x-request-id');
    const startLines = requestLogLines().filter(
      (line) => (line.req as Record<string, unknown>).requestId === startId,
    );
    expect(startLines.length).toBeGreaterThan(0);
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

  it('never logs the refresh cookie that logout reads', async () => {
    const response = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: 'refresh_token=secret-logout-refresh.aaa.bbb' },
    });
    expect(response.status).toBe(200);
    const id = response.headers.get('x-request-id');

    const lines = requestLogLines().filter(
      (line) => (line.req as Record<string, unknown>).requestId === id,
    );
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line.req).toEqual({
        requestId: id,
        method: 'POST',
        url: '/api/auth/logout',
        instanceId: hostname(),
      });
    }
    const writtenText = written.join('');
    expect(writtenText).not.toContain('secret-logout-refresh');
    expect(writtenText).not.toContain('refresh_token');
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

  it('never writes secrets or private message text from a request or an error object', async () => {
    const secrets = {
      authorization: 'e2e-header-access-token-6be1',
      cookie: 'e2e-header-refresh-cookie-6be1',
      hubSignature: 'e2e-hub-signature-6be1',
      telegramSecret: 'e2e-telegram-secret-6be1',
      queryToken: 'e2e-query-token-6be1',
      amzSignature: 'e2e-amz-signature-6be1',
      requestPassword: 'e2e-request-password-6be1',
      requestMessageBody: 'e2e-request-message-body-6be1',
      requestMessageContent: 'e2e-request-message-content-6be1',
      errorToken: 'e2e-error-token-6be1',
      errorPassword: 'e2e-error-password-6be1',
      errorSecret: 'e2e-error-secret-6be1',
      errorApiKey: 'e2e-error-api-key-6be1',
      errorMessageBody: 'e2e-error-message-body-6be1',
      errorMessageContent: 'e2e-error-message-content-6be1',
      errorPrompt: 'e2e-error-prompt-6be1',
      errorCompletion: 'e2e-error-completion-6be1',
    } as const;
    const writtenBefore = written.length;

    const response = await fetch(
      `${baseUrl}/api/auth/login?token=${secrets.queryToken}&X-Amz-Signature=${secrets.amzSignature}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${secrets.authorization}`,
          cookie: `refresh_token=${secrets.cookie}`,
          'x-hub-signature-256': secrets.hubSignature,
          'x-telegram-bot-api-secret-token': secrets.telegramSecret,
        },
        // No email: validation answers before the login service can touch the unavailable database.
        body: JSON.stringify({
          password: secrets.requestPassword,
          body: secrets.requestMessageBody,
          content: secrets.requestMessageContent,
        }),
      },
    );
    expect(response.status).toBe(400);
    const requestId = response.headers.get('x-request-id');
    expect(requestId).toBeTruthy();

    const error = Object.assign(new Error('redaction probe failed'), {
      token: secrets.errorToken,
      password: secrets.errorPassword,
      secret: secrets.errorSecret,
      apiKey: secrets.errorApiKey,
      body: secrets.errorMessageBody,
      content: secrets.errorMessageContent,
      prompt: secrets.errorPrompt,
      completion: secrets.errorCompletion,
    });
    app.get(PinoAppLogger).error(error, 'LoggingRedactionSpec');

    const output = written.slice(writtenBefore).join('');
    for (const secret of Object.values(secrets)) {
      expect(output).not.toContain(secret);
    }

    const requestLines = requestLogLines().filter(
      (line) => (line.req as Record<string, unknown>).requestId === requestId,
    );
    expect(requestLines.length).toBeGreaterThan(0);
    expect(requestLines[0]).toMatchObject({
      req: { method: 'POST', url: '/api/auth/login' },
    });

    const errorLine = logLines().find((line) => line.context === 'LoggingRedactionSpec');
    expect(errorLine).toMatchObject({
      err: {
        token: REDACTED,
        password: REDACTED,
        secret: REDACTED,
        apiKey: REDACTED,
        body: REDACTED,
        content: REDACTED,
        prompt: REDACTED,
        completion: REDACTED,
      },
    });
  });
});
