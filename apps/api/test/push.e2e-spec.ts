// The web push routes (UL-361) through the real pipes and guards' contract: validation, 401, 503
// and the answers. The repository and the push service call are mocked; the table itself is
// covered by test/integration/push-subscriptions.int-spec.ts.
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PushConfigResponseSchema, PushTestResponseSchema } from '@app/contracts';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import webPush from 'web-push';
import { configureApp } from '../src/app.setup.js';
import { RateLimiter } from '../src/core/rate-limit/rate-limiter.js';
import type { AuthRequest } from '../src/modules/auth/auth.request.js';
import { SEND_NOTIFICATION } from '../src/modules/push/push-sender.js';
import { PushSubscriptionsRepository } from '../src/modules/push/push-subscriptions.repository.js';
import { PushModule } from '../src/modules/push/push.module.js';

const user = {
  id: '019a8f00-0000-7000-8000-000000000004',
  name: 'Ada',
  email: 'ada@example.com',
  tz: 'Europe/Moscow',
  locale: null,
  emailVerified: true,
};

const SESSION_ID = '019a8f00-0000-7000-8000-000000000005';

// A throwaway pair made per run.
const vapid = webPush.generateVAPIDKeys();

const repository = {
  upsert: vi.fn<PushSubscriptionsRepository['upsert']>(),
  deleteOwn: vi.fn<PushSubscriptionsRepository['deleteOwn']>(),
  listForUser: vi.fn<PushSubscriptionsRepository['listForUser']>(),
  deleteByIds: vi.fn<PushSubscriptionsRepository['deleteByIds']>(),
};
const send = vi.fn();

const apps: INestApplication[] = [];

async function start(configured: boolean): Promise<string> {
  const env = configured
    ? {
        VAPID_PUBLIC_KEY: vapid.publicKey,
        VAPID_PRIVATE_KEY: vapid.privateKey,
        VAPID_SUBJECT: 'mailto:ops@example.com',
      }
    : {};
  const moduleRef = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => env] }),
      PushModule,
    ],
  })
    .overrideProvider(PushSubscriptionsRepository)
    .useValue(repository)
    .overrideProvider(SEND_NOTIFICATION)
    .useValue(send)
    // No Redis here: the limit of `POST /push/test` (UL-920) is the integration suite's.
    .overrideProvider(RateLimiter)
    .useValue({ consume: () => Promise.resolve({ allowed: true }) })
    .compile();
  const app = configureApp(moduleRef.createNestApplication({ logger: false }));
  // As AuthGuard does after authentication: only a request with credentials gets a user.
  app.useGlobalGuards({
    canActivate(context: ExecutionContext) {
      const request = context.switchToHttp().getRequest<AuthRequest>();
      if (request.headers.authorization) {
        request.user = { ...user };
        request.sessionId = SESSION_ID;
      }
      return true;
    },
  });
  await app.listen(0, '127.0.0.1');
  apps.push(app);
  return app.getUrl();
}

const configuredUrl = start(true);
const unconfiguredUrl = start(false);

afterAll(async () => {
  await Promise.all(apps.map((app) => app.close()));
});

beforeEach(() => {
  for (const mock of Object.values(repository))
    mock.mockReset().mockResolvedValue(undefined as never);
  repository.upsert.mockResolvedValue(true);
  repository.listForUser.mockResolvedValue([]);
  send.mockReset().mockResolvedValue({ statusCode: 201 });
});

async function call(
  path: string,
  {
    method = 'GET',
    body,
    auth = true,
    configured = true,
    headers = {},
  }: {
    method?: string;
    body?: unknown;
    auth?: boolean;
    configured?: boolean;
    headers?: Record<string, string>;
  } = {},
) {
  const base = await (configured ? configuredUrl : unconfiguredUrl);
  return fetch(`${base}/api/push/${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(auth ? { authorization: 'Bearer test-token' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const subscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
  keys: {
    p256dh:
      'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
    auth: 'tBHItJI5svbpez7KI4CCXg',
  },
};

describe('web push routes', () => {
  // GET config reads no user, so here only the real AuthGuard could refuse it; the routes that act
  // on the user's subscriptions refuse a guest themselves.
  it('answers 401 to a guest on every route that touches subscriptions', async () => {
    const responses = await Promise.all([
      call('subscriptions', { method: 'PUT', body: subscription, auth: false }),
      call('unsubscribe', {
        method: 'POST',
        body: { endpoint: subscription.endpoint },
        auth: false,
      }),
      call('test', { method: 'POST', auth: false }),
    ]);
    expect(responses.map((response) => response.status)).toEqual([401, 401, 401]);
  });

  it('serves the public key, and null while web push is off', async () => {
    const on = PushConfigResponseSchema.parse(await (await call('config')).json());
    expect(on).toEqual({ publicKey: vapid.publicKey });
    const off = PushConfigResponseSchema.parse(
      await (await call('config', { configured: false })).json(),
    );
    expect(off).toEqual({ publicKey: null });
  });

  it('stores a subscription with the user agent and answers 204', async () => {
    const response = await call('subscriptions', {
      method: 'PUT',
      body: subscription,
      headers: { 'user-agent': 'TestBrowser/1.0' },
    });
    expect(response.status).toBe(204);
    expect(repository.upsert).toHaveBeenCalledExactlyOnceWith(
      user.id,
      SESSION_ID,
      subscription,
      'TestBrowser/1.0',
    );
  });

  it('refuses an endpoint off the push services with 400 and an unconfigured server with 503', async () => {
    const invalid = await call('subscriptions', {
      method: 'PUT',
      body: { ...subscription, endpoint: 'https://169.254.169.254/latest' },
    });
    expect(invalid.status).toBe(400);
    const off = await call('subscriptions', {
      method: 'PUT',
      body: subscription,
      configured: false,
    });
    expect(off.status).toBe(503);
    expect(await off.json()).toMatchObject({ code: 'push.not_configured' });
    expect(repository.upsert).not.toHaveBeenCalled();
  });

  it('unsubscribes by endpoint with 204', async () => {
    const response = await call('unsubscribe', {
      method: 'POST',
      body: { endpoint: subscription.endpoint },
    });
    expect(response.status).toBe(204);
    expect(repository.deleteOwn).toHaveBeenCalledExactlyOnceWith(user.id, subscription.endpoint);
  });

  it('sends the test in the request language and reports the counts', async () => {
    repository.listForUser.mockResolvedValue([
      { id: 's1', endpoint: 'https://push.example/1', p256dh: 'p', auth: 'a' },
      { id: 's2', endpoint: 'https://push.example/2', p256dh: 'p', auth: 'a' },
    ]);
    send
      .mockResolvedValueOnce({ statusCode: 201 })
      .mockRejectedValueOnce(Object.assign(new Error('gone'), { statusCode: 410 }));
    repository.deleteByIds.mockResolvedValueOnce(1);

    const response = await call('test', { method: 'POST', headers: { 'accept-language': 'ru' } });
    expect(response.status).toBe(200);
    expect(PushTestResponseSchema.parse(await response.json())).toEqual({ sent: 1, removed: 1 });
    expect(repository.deleteByIds).toHaveBeenCalledExactlyOnceWith(['s2']);
    const payload = JSON.parse(String(send.mock.calls[0]?.[1])) as { title: string; url: string };
    expect(payload.title).toMatch(/тестовое уведомление$/);
    expect(payload.url).toBe('/settings/notifications');
  });
});
