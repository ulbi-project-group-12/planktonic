import { describe, expect, it } from 'vitest';
import {
  PUSH_TOKEN_MAX_LENGTH,
  PushDeviceNotFoundResponseSchema,
  PushDeviceParamsSchema,
  PushDeviceSchema,
  RegisterPushDeviceRequestSchema,
} from './push-device.js';

const request = {
  platform: 'ios',
  token: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
  appVersion: '1.4.0',
};

describe('RegisterPushDeviceRequestSchema', () => {
  it('accepts an APNs token and an FCM token', () => {
    expect(RegisterPushDeviceRequestSchema.parse(request)).toEqual(request);
    const fcm = { ...request, platform: 'android', token: 'dGVzdA:APA91bH-x_y' };
    expect(RegisterPushDeviceRequestSchema.parse(fcm)).toEqual(fcm);
  });

  it.each([
    ['an unknown platform', { platform: 'web' }],
    ['an empty token', { token: '' }],
    ['a token with spaces', { token: 'abc def' }],
    ['a token over the limit', { token: 'a'.repeat(PUSH_TOKEN_MAX_LENGTH + 1) }],
    ['a malformed app version', { appVersion: '1.4' }],
    ['a missing app version', { appVersion: undefined }],
  ])('rejects %s', (_name, patch) => {
    expect(RegisterPushDeviceRequestSchema.safeParse({ ...request, ...patch }).success).toBe(false);
  });
});

describe('PushDeviceSchema', () => {
  it('accepts a device and never carries the token', () => {
    const device = {
      id: '019a8f00-0000-7000-8000-0000000000d1',
      platform: 'android',
      appVersion: '1.4.0',
      registeredAt: '2026-12-01T10:00:00.000Z',
      lastSeenAt: '2026-12-10T12:00:00.000Z',
    };
    expect(PushDeviceSchema.parse({ ...device, token: 'secret' })).toEqual(device);
  });
});

describe('PushDeviceParamsSchema', () => {
  it('accepts a UUID and rejects anything else', () => {
    expect(
      PushDeviceParamsSchema.safeParse({ id: '019a8f00-0000-7000-8000-0000000000d1' }).success,
    ).toBe(true);
    expect(PushDeviceParamsSchema.safeParse({ id: '../me' }).success).toBe(false);
  });
});

describe('PushDeviceNotFoundResponseSchema', () => {
  it('accepts only the push_device.not_found 404', () => {
    const body = {
      statusCode: 404,
      code: 'push_device.not_found',
      message: 'Push device not found',
      error: 'Not Found',
    };
    expect(PushDeviceNotFoundResponseSchema.parse(body)).toEqual(body);
    expect(
      PushDeviceNotFoundResponseSchema.safeParse({ ...body, code: 'resource.not_found' }).success,
    ).toBe(false);
  });
});
