import {
  APP_VERSION_HEADER,
  type AppVersion,
  AppVersionSchema,
  CLIENT_HEADER,
  type MobilePlatform,
  MobilePlatformSchema,
} from '@app/contracts';
import { apiError } from '../errors/api-error.js';

/** Request headers as Express gives them: lower-case names, a repeated header as an array. */
export type RequestHeaders = Record<string, string | string[] | undefined>;

const CLIENT = CLIENT_HEADER.toLowerCase();
const APP_VERSION = APP_VERSION_HEADER.toLowerCase();

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? undefined : value;
}

/**
 * The native app a request comes from, from its `X-Client` header (UL-493, UL-492): `ios`,
 * `android`, or `null` when the header is absent (the web). Every place that treats native apps
 * differently asks this one function, so they cannot disagree about who is a native app: the
 * minimum-version check now, refresh tokens in the body instead of a cookie once UL-492 lands.
 *
 * Any other value, a repeated header included, is a 400 rather than "the web": an app that
 * misspells its platform would otherwise get cookies it cannot keep and skip the version check.
 */
export function clientPlatform(headers: RequestHeaders): MobilePlatform | null {
  const raw = headers[CLIENT];
  if (raw === undefined) return null;
  const parsed = MobilePlatformSchema.safeParse(single(raw));
  if (!parsed.success) throw apiError(400, 'app.client_invalid');
  return parsed.data;
}

/** The `X-App-Version` of a native app's request; 400 when it is missing or not `1.4.0`-shaped. */
export function appVersion(headers: RequestHeaders): AppVersion {
  const parsed = AppVersionSchema.safeParse(single(headers[APP_VERSION]));
  if (!parsed.success) throw apiError(400, 'app.version_invalid');
  return parsed.data;
}
