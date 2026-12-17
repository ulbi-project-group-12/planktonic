import { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { PushDevicesRepository } from './push-devices.repository.js';
import { PushDevicesService } from './push-devices.service.js';

const USER = '019a8f00-0000-7000-8000-000000000001';
const SESSION = '019a8f00-0000-7000-8000-000000000002';
const DEVICE = '019a8f00-0000-7000-8000-000000000003';

function setup() {
  const devices = { register: vi.fn(), deleteOwned: vi.fn() };
  const service = new PushDevicesService(devices as unknown as PushDevicesRepository);
  return { service, devices };
}

async function statusAndCode(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(HttpException);
  const exception = error as HttpException;
  return {
    status: exception.getStatus(),
    code: (exception.getResponse() as { code: string }).code,
  };
}

describe('PushDevicesService.register', () => {
  it('stores the token for the current session and maps the platform both ways', async () => {
    const { service, devices } = setup();
    const registeredAt = new Date('2026-12-01T10:00:00.000Z');
    const lastSeenAt = new Date('2026-12-10T12:00:00.000Z');
    devices.register.mockResolvedValue({
      id: DEVICE,
      platform: 'ANDROID',
      appVersion: '1.4.0',
      createdAt: registeredAt,
      lastSeenAt,
    });

    const result = await service.register(USER, SESSION, {
      platform: 'android',
      token: 'fcm-token',
      appVersion: '1.4.0',
    });

    expect(result).toEqual({
      id: DEVICE,
      platform: 'android',
      appVersion: '1.4.0',
      registeredAt: registeredAt.toISOString(),
      lastSeenAt: lastSeenAt.toISOString(),
    });
    expect(devices.register).toHaveBeenCalledExactlyOnceWith({
      userId: USER,
      sessionId: SESSION,
      platform: 'ANDROID',
      token: 'fcm-token',
      appVersion: '1.4.0',
      now: expect.any(Date) as Date,
    });
  });

  it('answers 403 when the session ended or is not this app’s', async () => {
    const { service, devices } = setup();
    devices.register.mockResolvedValue(null);

    await expect(
      statusAndCode(
        service.register(USER, SESSION, { platform: 'ios', token: 'apns', appVersion: '1.0.0' }),
      ),
    ).resolves.toEqual({ status: 403, code: 'access.forbidden' });
  });
});

describe('PushDevicesService.remove', () => {
  it('deletes only the caller’s own device', async () => {
    const { service, devices } = setup();
    devices.deleteOwned.mockResolvedValue(true);

    await expect(service.remove(USER, DEVICE)).resolves.toBeUndefined();
    expect(devices.deleteOwned).toHaveBeenCalledExactlyOnceWith(DEVICE, USER);
  });

  it('answers 404 for an unknown, already removed or foreign device', async () => {
    const { service, devices } = setup();
    devices.deleteOwned.mockResolvedValue(false);

    await expect(statusAndCode(service.remove(USER, DEVICE))).resolves.toEqual({
      status: 404,
      code: 'push_device.not_found',
    });
  });
});
