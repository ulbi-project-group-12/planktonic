import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DndStatusResponseSchema } from '@app/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureApp } from '../src/app.setup.js';
import type { AuthRequest, AuthenticatedUser } from '../src/modules/auth/auth.request.js';
import { DndRepository } from '../src/modules/notifications/dnd.repository.js';
import { NotificationsModule } from '../src/modules/notifications/notifications.module.js';
import { WorkHoursRepository } from '../src/modules/notifications/work-hours.repository.js';

const user: AuthenticatedUser = {
  id: '019a8f00-0000-7000-8000-000000000004',
  name: 'Ada',
  email: 'ada@example.com',
  tz: 'Asia/Vladivostok',
  locale: null,
  emailVerified: true,
};
const getUntil = vi.fn<DndRepository['getUntil']>();
const setUntil = vi.fn<DndRepository['setUntil']>();

let app: INestApplication | undefined;
let baseUrl: string;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [NotificationsModule] })
    .overrideProvider(DndRepository)
    .useValue({ getUntil, setUntil })
    // The module's other repository needs PrismaService, which only AppModule provides.
    .overrideProvider(WorkHoursRepository)
    .useValue({ get: vi.fn(), set: vi.fn() })
    .compile();
  app = configureApp(moduleRef.createNestApplication({ logger: false }));
  // The request user as AuthGuard supplies it: only a request with credentials gets one.
  app.useGlobalGuards({
    canActivate(context: ExecutionContext) {
      const request = context.switchToHttp().getRequest<AuthRequest>();
      if (request.headers.authorization) request.user = { ...user };
      return true;
    },
  });
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
});

beforeEach(() => {
  getUntil.mockReset().mockResolvedValue(null);
  setUntil.mockReset().mockResolvedValue();
});

afterAll(async () => {
  await app?.close();
});

function call(method: 'GET' | 'PUT' | 'DELETE', body?: unknown, withAuth = true) {
  return fetch(`${baseUrl}/api/users/me/dnd`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(withAuth ? { authorization: 'Bearer test-token' } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe('/api/users/me/dnd', () => {
  it('reads "off" by default', async () => {
    const response = await call('GET');
    expect(response.status).toBe(200);
    expect(DndStatusResponseSchema.parse(await response.json())).toEqual({ until: null });
  });

  it('switches on for an hour', async () => {
    const before = Date.now();
    const response = await call('PUT', { preset: 'hour' });

    expect(response.status).toBe(200);
    const { until } = DndStatusResponseSchema.parse(await response.json());
    const ends = Date.parse(until ?? '');
    expect(ends - before).toBeGreaterThanOrEqual(60 * 60 * 1000);
    expect(ends - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000);
    expect(setUntil).toHaveBeenCalledExactlyOnceWith(user.id, new Date(ends));
  });

  it('switches on until morning in the user zone', async () => {
    const response = await call('PUT', { preset: 'morning' });

    expect(response.status).toBe(200);
    const { until } = DndStatusResponseSchema.parse(await response.json());
    // 09:00 in Vladivostok (UTC+10, no daylight saving) is 23:00Z.
    expect(until).toMatch(/T23:00:00\.000Z$/);
  });

  it('switches on until a chosen moment', async () => {
    const until = new Date(Date.now() + 3 * 60 * 60 * 1000);
    until.setUTCMilliseconds(0);
    const response = await call('PUT', { preset: 'until', until: until.toISOString() });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ until: until.toISOString() });
    expect(setUntil).toHaveBeenCalledExactlyOnceWith(user.id, until);
  });

  it.each([
    [{ preset: 'until' }, 'validation.required'],
    [{ preset: 'until', until: '2020-01-01T00:00:00Z' }, 'dnd.until_in_past'],
    [{ preset: 'until', until: '2099-01-01T00:00:00Z' }, 'dnd.until_too_far'],
    [{ preset: 'hour', until: '2099-01-01T00:00:00Z' }, 'dnd.until_not_allowed'],
  ])('refuses %j', async (body, code) => {
    const response = await call('PUT', body);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ issues: [{ path: 'until', code }] });
    expect(setUntil).not.toHaveBeenCalled();
  });

  it('switches off', async () => {
    const response = await call('DELETE');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ until: null });
    expect(setUntil).toHaveBeenCalledExactlyOnceWith(user.id, null);
  });

  it('requires authentication', async () => {
    for (const method of ['GET', 'PUT', 'DELETE'] as const) {
      const response = await call(method, method === 'PUT' ? { preset: 'hour' } : undefined, false);
      expect(response.status).toBe(401);
    }
    expect(setUntil).not.toHaveBeenCalled();
  });
});
