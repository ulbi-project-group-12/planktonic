import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';
import { currentTotp } from './totp.js';

const apiDirectory = new URL('../../apps/api/', import.meta.url);

/**
 * Grants the platform admin role with the server CLI an operator uses (docs/platform-admin.md), so
 * its checks apply: confirmed email, 2FA on, no membership anywhere. `dist/cli.js` comes from the
 * build that `nest start` makes before the e2e api answers. Returns the admin's user id.
 */
export function grantPlatformAdmin(email: string): string {
  const cli = new URL('dist/cli.js', apiDirectory);
  if (!existsSync(cli)) {
    throw new Error('apps/api/dist/cli.js is missing: build @app/api before this test');
  }
  const output = execFileSync(
    process.execPath,
    [fileURLToPath(cli), 'platform-admin', 'grant', email, '--reason', 'e2e UL-741'],
    {
      cwd: fileURLToPath(apiDirectory),
      env: process.env,
      encoding: 'utf8',
      timeout: 60_000,
    },
  );
  const id = /\(([0-9a-f-]{36})\)/.exec(output)?.[1];
  if (id === undefined) throw new Error(`Unexpected answer of platform-admin grant: ${output}`);
  return id;
}

/**
 * Waits for a TOTP code other than `used`: the api accepts each 30-second step once, so a code
 * entered right after another one must come from a later step.
 */
export async function nextTotp(secret: string, used: string): Promise<string> {
  let code = used;
  await expect
    .poll(
      () => {
        code = currentTotp(secret);
        return code;
      },
      { message: 'the next TOTP step', timeout: 35_000, intervals: [1_000] },
    )
    .not.toBe(used);
  return code;
}
