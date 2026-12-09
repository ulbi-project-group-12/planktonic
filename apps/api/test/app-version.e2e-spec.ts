// Minimum native app version (UL-493) on the whole AppModule, with no database: the guard decides
// before anything reads one. iOS has a minimum of 1.9.0 and a store page; Android has neither.
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  AppUpdateRequiredResponseSchema,
  HttpErrorResponse,
  MobileConfigResponseSchema,
} from '@app/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const IOS_STORE = 'https://apps.apple.com/app/id0000000000';

let app: INestApplication;
let baseUrl: string;

beforeAll(async () => {
  // Before AppModule is loaded: ConfigModule reads the environment when the module is imported.
  process.env.MOBILE_MIN_VERSION_IOS = '1.9.0';
  process.env.MOBILE_STORE_URL_IOS = IOS_STORE;
  // Every variable is set here, Android's to empty (unset), so a value exported in the shell or a
  // CI job cannot change what the tests expect.
  process.env.MOBILE_MIN_VERSION_ANDROID = '';
  process.env.MOBILE_STORE_URL_ANDROID = '';
  const { AppModule } = await import('../src/app.module.js');
  const { configureApp } = await import('../src/app.setup.js');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = configureApp(moduleRef.createNestApplication({ logger: false }));
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
});

afterAll(async () => {
  await app.close();
});

const CHANNEL_MESSAGES = '/api/channels/019a8f00-0000-7000-8000-000000000004/messages';

function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${baseUrl}${path}`, { headers });
}

describe('minimum app version', () => {
  it('leaves the web alone: no X-Client, no check', async () => {
    expect((await get(CHANNEL_MESSAGES)).status).toBe(401);
  });

  it('answers 426 with the minimum and store page to an older app, before the auth guard', async () => {
    const response = await get(CHANNEL_MESSAGES, { 'X-Client': 'ios', 'X-App-Version': '1.8.9' });
    expect(response.status).toBe(426);
    const body = AppUpdateRequiredResponseSchema.parse(await response.json());
    expect(body).toMatchObject({
      code: 'app.update_required',
      error: 'Upgrade Required',
      platform: 'ios',
      minVersion: '1.9.0',
      storeUrl: IOS_STORE,
      params: { minVersion: '1.9.0' },
      message: 'Update the app to version 1.9.0 or later to continue',
    });
    // Deliberate (docs/api-openapi.md): no protocol to upgrade to, clients go by `code`.
    expect(response.headers.get('upgrade')).toBeNull();
  });

  it('refuses public routes too, before their body is validated', async () => {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'X-Client': 'ios', 'X-App-Version': '1.0.0', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(426);
  });

  it('compares versions as numbers: 1.10.0 is above 1.9.0', async () => {
    const response = await get(CHANNEL_MESSAGES, { 'X-Client': 'ios', 'X-App-Version': '1.10.0' });
    expect(response.status).toBe(401);
  });

  it('lets the minimum itself through', async () => {
    const response = await get(CHANNEL_MESSAGES, { 'X-Client': 'ios', 'X-App-Version': '1.9.0' });
    expect(response.status).toBe(401);
  });

  it('has no minimum where none is set', async () => {
    const response = await get(CHANNEL_MESSAGES, {
      'X-Client': 'android',
      'X-App-Version': '0.0.1',
    });
    expect(response.status).toBe(401);
  });

  it('serves the health checks and the mobile config to an outdated app', async () => {
    const outdated = { 'X-Client': 'ios', 'X-App-Version': '1.0.0' };
    expect((await get('/api/health', outdated)).status).toBe(200);

    const response = await get('/api/config/mobile', outdated);
    expect(response.status).toBe(200);
    expect(MobileConfigResponseSchema.parse(await response.json())).toEqual({
      ios: { minVersion: '1.9.0', storeUrl: IOS_STORE },
      android: { minVersion: '0.0.0', storeUrl: null },
    });
  });

  it.each([
    [{ 'X-Client': 'web' }, 'app.client_invalid'],
    [{ 'X-Client': 'IOS', 'X-App-Version': '2.0.0' }, 'app.client_invalid'],
    [{ 'X-Client': 'ios' }, 'app.version_invalid'],
    [{ 'X-Client': 'ios', 'X-App-Version': '1.10' }, 'app.version_invalid'],
  ])('answers 400 to headers it cannot read: %o', async (headers, code) => {
    const response = await get(CHANNEL_MESSAGES, headers);
    expect(response.status).toBe(400);
    expect(HttpErrorResponse.parse(await response.json()).code).toBe(code);
  });
});
