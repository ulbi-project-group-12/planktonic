import { z } from 'zod';
import { HttpErrorResponse } from './errors.js';

/**
 * Header a native app sends with every request: `ios` or `android` (UL-493, UL-492). The web never
 * sends it, so its absence means a browser. The api reads it in one place
 * (`apps/api/src/core/client/client-platform.ts`) for the minimum-version check, and for refresh
 * token delivery once UL-492 lands.
 */
export const CLIENT_HEADER = 'X-Client';

/** Header with the app's own version, `major.minor.patch` (`1.4.0`), sent next to `X-Client`. */
export const APP_VERSION_HEADER = 'X-App-Version';

export const MOBILE_PLATFORMS = ['ios', 'android'] as const;

export const MobilePlatformSchema = z.enum(MOBILE_PLATFORMS).meta({
  id: 'MobilePlatform',
  description: 'Value of the `X-Client` header a native app sends.',
});

export type MobilePlatform = z.infer<typeof MobilePlatformSchema>;

/**
 * `major.minor.patch`, each part a number without leading zeros (at most 9 digits, so it compares
 * as a plain number). The marketing version: CFBundleShortVersionString on iOS, versionName on
 * Android.
 */
export const APP_VERSION_PATTERN = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

export const AppVersionSchema = z.string().regex(APP_VERSION_PATTERN, {
  error: 'Expected a version like 1.4.0',
});

export type AppVersion = z.infer<typeof AppVersionSchema>;

/**
 * Compares two versions part by part as numbers, so `1.10.0` is above `1.9.0` (a string compare
 * would say the opposite). Negative when `a` is lower, zero when equal, positive when higher.
 * Both must match `APP_VERSION_PATTERN`.
 */
export function compareAppVersions(a: AppVersion, b: AppVersion): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/** What one platform's app needs to know before it talks to the api. */
export const MobilePlatformConfigSchema = z
  .object({
    /** The lowest app version the api serves; `0.0.0` when there is no minimum. */
    minVersion: AppVersionSchema,
    /** The app's store page, `null` until the app is listed. */
    storeUrl: z.url().nullable(),
  })
  .meta({ id: 'MobilePlatformConfig' });

export type MobilePlatformConfig = z.infer<typeof MobilePlatformConfigSchema>;

/**
 * `GET /api/config/mobile` (UL-493): public, and answered whatever version the app reports, so an
 * outdated app can still learn that it must update.
 */
export const MobileConfigResponseSchema = z
  .object({
    ios: MobilePlatformConfigSchema,
    android: MobilePlatformConfigSchema,
  })
  .meta({ id: 'MobileConfigResponse' });

export type MobileConfigResponse = z.infer<typeof MobileConfigResponseSchema>;

/**
 * `426` from any route when `X-App-Version` is below the platform's minimum (UL-493). Clients
 * recognise it by `code`, not by the status or headers: the api sends no `Upgrade` header, which
 * RFC 9110 §15.5.22 expects of a 426 (see docs/api-openapi.md, UL-493).
 */
export const AppUpdateRequiredResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(426),
  code: z.literal('app.update_required'),
  platform: MobilePlatformSchema,
  minVersion: AppVersionSchema,
  storeUrl: z.url().nullable(),
}).meta({ id: 'AppUpdateRequiredResponse' });

export type AppUpdateRequiredResponse = z.infer<typeof AppUpdateRequiredResponseSchema>;
