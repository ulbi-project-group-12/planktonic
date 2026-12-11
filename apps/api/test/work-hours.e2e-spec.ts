import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { WorkHoursResponseSchema } from '@app/contracts';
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
const get = vi.fn<WorkHoursRepository['get']>();
const set = vi.fn<WorkHoursRepository['set']>();

let app: INestApplication | undefined;
let baseUrl: string;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [NotificationsModule] })
    .overrideProvider(WorkHoursRepository)
    .useValue({ get, set })
    .overrideProvider(DndRepository)
    .useValue({ getUntil: vi.fn(), setUntil: vi.fn() })
    .compile();
  app = configureApp(moduleRef.createNestApplication({ logger: false }));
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
  get.mockReset().mockResolvedValue(null);
  set.mockReset().mockResolvedValue();
});

afterAll(async () => {
  await app?.close();
});

function call(method: 'GET' | 'PUT', body?: unknown, withAuth = true) {
  return fetch(`${baseUrl}/api/users/me/work-hours`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(withAuth ? { authorization: 'Bearer test-token' } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe('/api/users/me/work-hours', () => {
  it('reads "not set" by default', async () => {
    const response = await call('GET');
    expect(response.status).toBe(200);
    expect(WorkHoursResponseSchema.parse(await response.json())).toEqual({ workHours: null });
  });

  it('stores working hours', async () => {
    const workHours = { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };
    const response = await call('PUT', { workHours });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ workHours });
    expect(set).toHaveBeenCalledExactlyOnceWith(user.id, workHours);
  });

  it('clears working hours', async () => {
    const response = await call('PUT', { workHours: null });
    expect(response.status).toBe(200);
    expect(set).toHaveBeenCalledExactlyOnceWith(user.id, null);
  });

  it.each([
    [{ days: [1], start: '18:00', end: '09:00' }, 'workHours.end', 'work_hours.end_before_start'],
    [{ days: [1, 1], start: '09:00', end: '18:00' }, 'workHours.days', 'work_hours.days_repeated'],
    [{ days: [], start: '09:00', end: '18:00' }, 'workHours.days', 'validation.too_few_items'],
    [{ days: [8], start: '09:00', end: '18:00' }, 'workHours.days.0', 'validation.too_big'],
    [{ days: [1], start: '9:00', end: '18:00' }, 'workHours.start', 'validation.invalid_format'],
  ])('refuses %j', async (workHours, path, code) => {
    const response = await call('PUT', { workHours });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { issues: { path: string; code: string }[] };
    expect(body.issues.map((issue) => `${issue.path} ${issue.code}`)).toContain(`${path} ${code}`);
    expect(set).not.toHaveBeenCalled();
  });

  it('requires authentication', async () => {
    expect((await call('GET', undefined, false)).status).toBe(401);
    expect((await call('PUT', { workHours: null }, false)).status).toBe(401);
    expect(set).not.toHaveBeenCalled();
  });
});
