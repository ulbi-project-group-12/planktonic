import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRODUCT_SLUG } from '@app/config/product';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANDROID_PACKAGE_NAME,
  APP_LINK_PATHS,
  appleAppSiteAssociationRoute,
  assetLinksRoute,
  buildAppleAppSiteAssociation,
  buildAssetLinks,
  IOS_BUNDLE_ID,
} from '.';

// Placeholders shaped like the real values; none of them belongs to a real team or key.
const TEAM_ID = 'ABCDE12345';
const FINGERPRINT_A = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0'))
  .join(':')
  .toUpperCase();
const FINGERPRINT_B = Array.from({ length: 32 }, () => 'FF').join(':');

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '../../../app/.well-known');

describe('app identifiers', () => {
  it('match the ids the native projects derive from the slug', () => {
    expect(IOS_BUNDLE_ID).toBe(`app.${PRODUCT_SLUG}`);
    expect(ANDROID_PACKAGE_NAME).toBe(`app.${PRODUCT_SLUG.replaceAll('-', '_')}`);
    // The store build's id: in project.yml, or in Config/Prod.xcconfig once the iOS app has one
    // configuration per environment (UL-498).
    const iosRoot = join(here, '../../../../ios');
    const prodConfig = join(iosRoot, 'Config/Prod.xcconfig');
    if (existsSync(prodConfig)) {
      expect(readFileSync(prodConfig, 'utf8')).toMatch(/^APP_BUNDLE_ID = app\.\$\(APP_SLUG\)$/m);
    } else {
      expect(readFileSync(join(iosRoot, 'project.yml'), 'utf8')).toContain(
        'PRODUCT_BUNDLE_IDENTIFIER: app.$(APP_SLUG)',
      );
    }
    const android = readFileSync(join(here, '../../../../android/app/build.gradle.kts'), 'utf8');
    expect(android).toContain('applicationId = "app.$productIdSegment"');
    expect(android).toContain(`replace('-', '_')`);
  });
});

describe('buildAppleAppSiteAssociation', () => {
  it('is absent without a Team ID', () => {
    expect(buildAppleAppSiteAssociation({})).toEqual({ ok: false, reason: 'unset' });
    expect(buildAppleAppSiteAssociation({ APPLE_TEAM_ID: '  ' })).toEqual({
      ok: false,
      reason: 'unset',
    });
  });

  it.each(['abcde12345', 'ABCDE1234', 'ABCDE123456', 'ABCDE-1234'])(
    'rejects the malformed Team ID %s',
    (teamId) => {
      expect(buildAppleAppSiteAssociation({ APPLE_TEAM_ID: teamId })).toEqual({
        ok: false,
        reason: 'invalid',
        variable: 'APPLE_TEAM_ID',
      });
    },
  );

  it('lists the app links paths and passkey credentials for the release app', () => {
    const result = buildAppleAppSiteAssociation({ APPLE_TEAM_ID: ` ${TEAM_ID} ` });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const appId = `${TEAM_ID}.${IOS_BUNDLE_ID}`;
    expect(result.value.applinks.details).toHaveLength(1);
    expect(result.value.applinks.details[0]?.appIDs).toEqual([appId]);
    const paths = result.value.applinks.details[0]?.components.map((c) => c['/']);
    expect(paths).toEqual(['/login/link', '/verify-email', '/invite/*', '/channel-invite/*']);
    // Tokens travel in the fragment: no component may restrict `#` or the query.
    for (const component of result.value.applinks.details[0]?.components ?? []) {
      expect(Object.keys(component).sort()).toEqual(['/', 'comment']);
    }
    expect(result.value.webcredentials).toEqual({ apps: [appId] });
  });

  it('adds the staging and debug builds when MOBILE_LINKS_DEV_APPS is on', () => {
    const result = buildAppleAppSiteAssociation({
      APPLE_TEAM_ID: TEAM_ID,
      MOBILE_LINKS_DEV_APPS: 'TRUE',
    });
    expect(result.ok && result.value.webcredentials.apps).toEqual([
      `${TEAM_ID}.${IOS_BUNDLE_ID}`,
      `${TEAM_ID}.${IOS_BUNDLE_ID}.staging`,
      `${TEAM_ID}.${IOS_BUNDLE_ID}.dev`,
    ]);
    const off = buildAppleAppSiteAssociation({
      APPLE_TEAM_ID: TEAM_ID,
      MOBILE_LINKS_DEV_APPS: 'yes',
    });
    expect(off.ok && off.value.webcredentials.apps).toEqual([`${TEAM_ID}.${IOS_BUNDLE_ID}`]);
  });
});

describe('buildAssetLinks', () => {
  it('is absent without fingerprints', () => {
    expect(buildAssetLinks({})).toEqual({ ok: false, reason: 'unset' });
  });

  it.each([
    'AB:CD',
    `${FINGERPRINT_A}:00`,
    FINGERPRINT_A.replaceAll(':', ''),
    `${FINGERPRINT_A},nope`,
    ',',
  ])('rejects the malformed list %s', (value) => {
    expect(buildAssetLinks({ ANDROID_CERT_SHA256: value })).toEqual({
      ok: false,
      reason: 'invalid',
      variable: 'ANDROID_CERT_SHA256',
    });
  });

  it('grants App Links and passkey credentials to the release app', () => {
    const result = buildAssetLinks({
      ANDROID_CERT_SHA256: ` ${FINGERPRINT_A.toLowerCase()} , ${FINGERPRINT_B},${FINGERPRINT_A}`,
    });
    expect(result).toEqual({
      ok: true,
      value: [
        {
          relation: [
            'delegate_permission/common.handle_all_urls',
            'delegate_permission/common.get_login_creds',
          ],
          target: {
            namespace: 'android_app',
            package_name: ANDROID_PACKAGE_NAME,
            sha256_cert_fingerprints: [FINGERPRINT_A, FINGERPRINT_B],
          },
        },
      ],
    });
  });

  it('adds the staging and debug builds when MOBILE_LINKS_DEV_APPS is on', () => {
    const result = buildAssetLinks({
      ANDROID_CERT_SHA256: FINGERPRINT_A,
      MOBILE_LINKS_DEV_APPS: '1',
    });
    expect(result.ok && result.value.map((s) => s.target.package_name)).toEqual([
      ANDROID_PACKAGE_NAME,
      `${ANDROID_PACKAGE_NAME}.staging`,
      `${ANDROID_PACKAGE_NAME}.dev`,
    ]);
  });
});

describe('the .well-known routes', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('exist at the exact paths the verifiers fetch, forced dynamic', () => {
    for (const file of ['apple-app-site-association/route.ts', 'assetlinks.json/route.ts']) {
      const path = join(appDir, file);
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, 'utf8')).toContain("export const dynamic = 'force-dynamic'");
    }
  });

  it('serve the AASA as JSON with 200, no redirect and no extension needed', async () => {
    vi.stubEnv('APPLE_TEAM_ID', TEAM_ID);
    vi.stubEnv('MOBILE_LINKS_DEV_APPS', '');
    const response = appleAppSiteAssociationRoute();
    expect(response.status).toBe(200);
    expect(response.redirected).toBe(false);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('content-type')).toBe('application/json');
    const body: unknown = await response.json();
    expect(body).toMatchObject({
      applinks: { details: [{ appIDs: [`${TEAM_ID}.${IOS_BUNDLE_ID}`] }] },
      webcredentials: { apps: [`${TEAM_ID}.${IOS_BUNDLE_ID}`] },
    });
    expect(APP_LINK_PATHS).toHaveLength(4);
  });

  it('serve assetlinks.json as JSON with 200 and no redirect', async () => {
    vi.stubEnv('ANDROID_CERT_SHA256', FINGERPRINT_A);
    vi.stubEnv('MOBILE_LINKS_DEV_APPS', '');
    const response = assetLinksRoute();
    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual([
      expect.objectContaining({
        target: expect.objectContaining({ sha256_cert_fingerprints: [FINGERPRINT_A] }) as unknown,
      }),
    ]);
  });

  it('answer 404 without config, and log only the variable name when it is malformed', () => {
    vi.stubEnv('APPLE_TEAM_ID', '');
    vi.stubEnv('ANDROID_CERT_SHA256', '');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(appleAppSiteAssociationRoute().status).toBe(404);
    expect(assetLinksRoute().status).toBe(404);
    expect(error).not.toHaveBeenCalled();

    vi.stubEnv('APPLE_TEAM_ID', 'secret-bad');
    const response = appleAppSiteAssociationRoute();
    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(error).toHaveBeenCalledOnce();
    expect(String(error.mock.calls[0]?.[0])).toContain('APPLE_TEAM_ID');
    expect(String(error.mock.calls[0]?.[0])).not.toContain('secret-bad');
  });
});
