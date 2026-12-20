import { PRODUCT_SLUG } from '@app/config/product';

/**
 * Universal Links (iOS) and App Links (Android), UL-494: the two association files the stores'
 * verifiers fetch from every host that the letters link to (APP_PUBLIC_URL) and from the landing
 * host. Both are built per request from the web container's environment, so staging and
 * production serve their own values from one image:
 *
 * - `APPLE_TEAM_ID`: the Apple Developer Team ID, 10 characters A–Z/0–9. Unset: the AASA answers
 *   404 (an app ID without a team cannot exist).
 * - `ANDROID_CERT_SHA256`: comma-separated SHA-256 fingerprints of the signing certificates,
 *   `AB:CD:…` (32 bytes). Production needs both the upload key and the Play App Signing key from
 *   Play Console. Unset: assetlinks.json answers 404.
 * - `MOBILE_LINKS_DEV_APPS`: `true`/`1` also lists the non-store builds (`<id>.staging`, `<id>.dev`),
 *   for staging. Android's staging build type is `.staging` and its debug `.dev` (UL-510); iOS has
 *   `.dev` today. An id with no installed app is harmless.
 *
 * A malformed value counts as unset, so a typo never publishes a wrong association; the route
 * logs which variable was rejected, never its value.
 */

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The paths that open the app when it is installed: sign-in, verification and password reset links,
 * invites. On iOS this list alone decides, for every installed version: one without a screen for a
 * path hands the link to the browser. Android opens only the paths in its own intent filters.
 */
export const APP_LINK_PATHS = [
  '/login/link',
  '/verify-email',
  '/reset-password',
  '/invite/*',
  '/channel-invite/*',
] as const;

/** iOS bundle id, as the iOS app's project.yml derives it from the slug (mobile repository). */
export const IOS_BUNDLE_ID = `app.${PRODUCT_SLUG}`;

/**
 * Android applicationId, as the Android app's app/build.gradle.kts derives it (mobile
 * repository): a package name segment
 * cannot hold a hyphen, so hyphens of the slug become underscores.
 */
export const ANDROID_PACKAGE_NAME = `app.${PRODUCT_SLUG.replaceAll('-', '_')}`;

/** Suffixes of the non-store builds: staging, then debug (the apps' build types and configs). */
const DEV_SUFFIXES = ['.staging', '.dev'] as const;

const TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/;
const FINGERPRINT_PATTERN = /^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/;

export type AppLinksConfigResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'unset' }
  | { ok: false; reason: 'invalid'; variable: string };

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

function withDevApps(env: Env): boolean {
  const flag = clean(env.MOBILE_LINKS_DEV_APPS)?.toLowerCase();
  return flag === 'true' || flag === '1';
}

function ids(base: string, env: Env): string[] {
  return withDevApps(env) ? [base, ...DEV_SUFFIXES.map((suffix) => `${base}${suffix}`)] : [base];
}

export interface AppleAppSiteAssociation {
  applinks: {
    details: {
      appIDs: string[];
      components: { '/': string; comment: string }[];
    }[];
  };
  webcredentials: { apps: string[] };
}

/**
 * The apple-app-site-association document, or why there is none. Components match the path only:
 * the letters carry their tokens in the fragment (`/login/link#…`), and a component without a `#`
 * key matches any fragment.
 */
export function buildAppleAppSiteAssociation(
  env: Env,
): AppLinksConfigResult<AppleAppSiteAssociation> {
  const teamId = clean(env.APPLE_TEAM_ID);
  if (teamId === undefined) return { ok: false, reason: 'unset' };
  if (!TEAM_ID_PATTERN.test(teamId)) {
    return { ok: false, reason: 'invalid', variable: 'APPLE_TEAM_ID' };
  }
  const appIds = ids(IOS_BUNDLE_ID, env).map((bundleId) => `${teamId}.${bundleId}`);
  return {
    ok: true,
    value: {
      applinks: {
        details: [
          {
            appIDs: appIds,
            components: APP_LINK_PATHS.map((path) => ({ '/': path, comment: `UL-494 ${path}` })),
          },
        ],
      },
      // Passkeys (UL-532): the app may use this site's credentials.
      webcredentials: { apps: appIds },
    },
  };
}

export interface AssetLinksStatement {
  relation: string[];
  target: {
    namespace: 'android_app';
    package_name: string;
    sha256_cert_fingerprints: string[];
  };
}

/**
 * The assetlinks.json statements, or why there are none: App Links for every path
 * (`handle_all_urls`; the app's intent filters narrow it to the paths it has a screen for) and the
 * site's credentials for passkeys (`get_login_creds`, UL-533).
 */
export function buildAssetLinks(env: Env): AppLinksConfigResult<AssetLinksStatement[]> {
  const raw = clean(env.ANDROID_CERT_SHA256);
  if (raw === undefined) return { ok: false, reason: 'unset' };
  const fingerprints = raw
    .split(',')
    .map((entry) => entry.trim().toUpperCase())
    .filter((entry) => entry !== '');
  if (
    fingerprints.length === 0 ||
    !fingerprints.every((entry) => FINGERPRINT_PATTERN.test(entry))
  ) {
    return { ok: false, reason: 'invalid', variable: 'ANDROID_CERT_SHA256' };
  }
  const unique = [...new Set(fingerprints)];
  return {
    ok: true,
    value: ids(ANDROID_PACKAGE_NAME, env).map((packageName) => ({
      relation: [
        'delegate_permission/common.handle_all_urls',
        'delegate_permission/common.get_login_creds',
      ],
      target: {
        namespace: 'android_app',
        package_name: packageName,
        sha256_cert_fingerprints: unique,
      },
    })),
  };
}
