// UL-176 done criteria as a test: an unhandled error of a real Nest app (pino-http request ids,
// the global ApiExceptionFilter, SentryModule) becomes one Sentry event that carries requestId and
// instanceId and holds no request body, Authorization header, cookie, query token or message text.
// The SDK runs with the production options and a fake transport: nothing leaves the process.
import { Body, Controller, Get, type INestApplication, Post } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as Sentry from '@sentry/nestjs';
import { SentryModule } from '@sentry/nestjs/setup';
import { hostname } from 'node:os';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { configureApp } from '../src/app.setup.js';
import { validateEnv } from '../src/core/config/env.js';
import { errorReportingClientOptions } from '../src/core/errors/error-reporting.js';
import { InstanceModule } from '../src/core/instance/instance.module.js';
import { LoggingModule } from '../src/core/logging/logging.module.js';

const MESSAGE_TEXT = 'private message text nobody but the channel may read';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2lnbmF0dXJlLXZhbHVl';
const REFRESH_COOKIE = 'refresh_token=refresh-cookie-value-0123456789';
const QUERY_TOKEN = 'query-token-value-0123456789';

@Controller('probe')
class ProbeController {
  private crashes = 0;

  @Post('crash')
  crash(@Body() body: { content?: string }): never {
    // The way a driver error reads: a summary line, then the arguments it was given. The count
    // keeps the SDK's dedupe from folding one test's crash into the previous test's.
    this.crashes += 1;
    throw new Error(
      `Failed to save message ${String(this.crashes)}\n  content: ${body.content ?? ''}`,
    );
  }

  @Get('handled')
  handled(): never {
    throw new Error('second crash');
  }
}

const events: Sentry.ErrorEvent[] = [];
let app: INestApplication;
let baseUrl: string;

beforeAll(async () => {
  Sentry.init({
    ...errorReportingClientOptions({
      dsn: 'https://public@errors.example.test/1',
      environment: 'test',
      release: 'v0.0.0-test',
      instanceId: hostname(),
    }),
    // What the SDK would send: every envelope item, after beforeSend.
    transport: () => ({
      send: (envelope) => {
        for (const [header, payload] of envelope[1]) {
          if (header.type === 'event') events.push(payload as Sentry.ErrorEvent);
        }
        return Promise.resolve({});
      },
      flush: () => Promise.resolve(true),
    }),
  });

  const moduleRef = await Test.createTestingModule({
    imports: [
      SentryModule.forRoot(),
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, validate: validateEnv }),
      InstanceModule,
      LoggingModule,
    ],
    controllers: [ProbeController],
  }).compile();
  app = configureApp(moduleRef.createNestApplication({ logger: false }));
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
});

afterAll(async () => {
  await app.close();
  await Sentry.close();
});

beforeEach(() => {
  events.length = 0;
});

async function crash(): Promise<{ response: Response; event: Sentry.ErrorEvent }> {
  const response = await fetch(`${baseUrl}/api/probe/crash?token=${QUERY_TOKEN}&page=2`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${JWT}`,
      cookie: REFRESH_COOKIE,
      'content-type': 'application/json',
      'x-request-id': 'error-reporting-request-1',
    },
    body: JSON.stringify({ content: MESSAGE_TEXT }),
  });
  await Sentry.flush(2000);
  expect(events).toHaveLength(1);
  return { response, event: events[0]! };
}

describe('error events of the api', () => {
  it('carry requestId, instanceId, environment and release', async () => {
    const { response, event } = await crash();
    expect(response.status).toBe(500);
    expect(response.headers.get('x-request-id')).toBe('error-reporting-request-1');
    expect(event.tags).toMatchObject({
      requestId: 'error-reporting-request-1',
      instanceId: hostname(),
      context: 'http',
    });
    expect(event).toMatchObject({ environment: 'test', release: 'v0.0.0-test' });
    // The route pattern, from SentryModule's interceptor: never the URL with its query.
    expect(event.transaction).toBe('POST /api/probe/crash');
    expect(event.exception?.values?.[0]?.type).toBe('Error');
    expect(event.exception?.values?.[0]?.value).toMatch(/^Failed to save message \d+$/);
  });

  it('hold no body, Authorization header, cookie, query token or message text', async () => {
    const { event } = await crash();
    expect(event.request ?? {}).not.toHaveProperty('data');
    expect(event.request ?? {}).not.toHaveProperty('headers');
    expect(event.request ?? {}).not.toHaveProperty('cookies');
    expect(event.request ?? {}).not.toHaveProperty('query_string');
    expect(event).not.toHaveProperty('user');
    expect(event).not.toHaveProperty('breadcrumbs');

    const serialized = JSON.stringify(event);
    for (const secret of [MESSAGE_TEXT, JWT, REFRESH_COOKIE, 'refresh-cookie-value', QUERY_TOKEN]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('are not sent for errors the api answers on purpose', async () => {
    const notFound = await fetch(`${baseUrl}/api/probe/missing`);
    const badJson = await fetch(`${baseUrl}/api/probe/crash`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    await Sentry.flush(2000);
    expect([notFound.status, badJson.status]).toEqual([404, 400]);
    expect(events).toHaveLength(0);
  });

  it('give each request its own requestId', async () => {
    await crash();
    events.length = 0;
    const response = await fetch(`${baseUrl}/api/probe/handled`);
    await Sentry.flush(2000);
    expect(events).toHaveLength(1);
    expect(events[0]?.tags?.requestId).toBe(response.headers.get('x-request-id'));
    expect(events[0]?.tags?.requestId).not.toBe('error-reporting-request-1');
  });
});
