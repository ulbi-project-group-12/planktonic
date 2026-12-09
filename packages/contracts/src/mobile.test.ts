import { describe, expect, it } from 'vitest';
import {
  AppUpdateRequiredResponseSchema,
  AppVersionSchema,
  compareAppVersions,
  MobileConfigResponseSchema,
} from './mobile.js';

describe('AppVersionSchema', () => {
  it.each(['0.0.0', '1.4.0', '10.20.30', '999999999.0.1'])('accepts %s', (version) => {
    expect(AppVersionSchema.safeParse(version).success).toBe(true);
  });

  it.each([
    '1.4',
    '1.4.0.1',
    'v1.4.0',
    '01.4.0',
    '1.4.0-beta',
    ' 1.4.0',
    '1.4.x',
    '1000000000.0.0',
  ])('rejects %s', (version) => {
    expect(AppVersionSchema.safeParse(version).success).toBe(false);
  });
});

describe('compareAppVersions', () => {
  it('compares each part as a number, not as text', () => {
    expect(compareAppVersions('1.10.0', '1.9.0')).toBe(1);
    expect(compareAppVersions('1.9.0', '1.10.0')).toBe(-1);
    expect(compareAppVersions('2.0.0', '1.99.99')).toBe(1);
    expect(compareAppVersions('1.4.10', '1.4.9')).toBe(1);
  });

  it('is zero for equal versions', () => {
    expect(compareAppVersions('1.4.0', '1.4.0')).toBe(0);
  });
});

describe('MobileConfigResponseSchema', () => {
  it('accepts a minimum per platform, with or without a store page', () => {
    expect(
      MobileConfigResponseSchema.parse({
        ios: { minVersion: '1.2.0', storeUrl: 'https://apps.apple.com/app/id1' },
        android: { minVersion: '0.0.0', storeUrl: null },
      }),
    ).toBeDefined();
  });
});

describe('AppUpdateRequiredResponseSchema', () => {
  it('accepts the 426 body', () => {
    expect(
      AppUpdateRequiredResponseSchema.parse({
        statusCode: 426,
        code: 'app.update_required',
        params: { minVersion: '1.2.0' },
        message: 'Update the app to version 1.2.0 or later to continue',
        error: 'Upgrade Required',
        platform: 'ios',
        minVersion: '1.2.0',
        storeUrl: null,
      }),
    ).toBeDefined();
  });

  it('rejects another status', () => {
    expect(
      AppUpdateRequiredResponseSchema.safeParse({
        statusCode: 400,
        code: 'app.update_required',
        message: 'x',
        error: 'Bad Request',
        platform: 'ios',
        minVersion: '1.2.0',
        storeUrl: null,
      }).success,
    ).toBe(false);
  });
});
