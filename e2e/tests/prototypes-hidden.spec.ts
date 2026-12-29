import { expect, test } from '@playwright/test';

// UL-471: the internal prototype and demo routes are not served without ENABLE_PROTOTYPES. The
// harness pins the flag off (scripts/e2e.mjs), as in production, so they must answer 404: under
// `next dev` and in the built app that CI runs.
test.use({ storageState: { cookies: [], origins: [] } });

for (const path of ['/prototype', '/api-demo', '/prototype/virtualization']) {
  test(`${path} answers 404 with prototypes off`, async ({ request }) => {
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status()).toBe(404);
  });
}
