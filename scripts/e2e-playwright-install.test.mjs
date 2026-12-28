// node --test --test-reporter=tap scripts/e2e-playwright-install.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./e2e-playwright-install.sh', import.meta.url));
// The script runs only on the Linux runners.
const skip = process.platform === 'win32';

/**
 * Runs the script with a `pnpm` that fails `failures` times and a `sudo` that just runs its
 * arguments, against a source directory of its own.
 */
function run(failures) {
  const dir = mkdtempSync(join(tmpdir(), 'playwright-install-'));
  const calls = join(dir, 'calls');
  writeFileSync(
    join(dir, 'pnpm'),
    `#!/usr/bin/env bash\necho "$*" >> "${calls}"\n[ "$(wc -l < "${calls}")" -gt ${failures} ]\n`,
  );
  writeFileSync(join(dir, 'sudo'), '#!/usr/bin/env bash\nexec "$@"\n');
  chmodSync(join(dir, 'pnpm'), 0o755);
  chmodSync(join(dir, 'sudo'), 0o755);
  writeFileSync(join(dir, 'microsoft-prod.list'), 'deb https://packages.microsoft.com/u noble\n');
  writeFileSync(join(dir, 'ubuntu.sources'), 'URIs: http://archive.ubuntu.com/ubuntu\n');
  try {
    const { status } = spawnSync('bash', [script, 'install-deps'], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        APT_SOURCES_DIR: dir,
        RETRY_DELAY: '0',
      },
    });
    return {
      status,
      calls: readFileSync(calls, 'utf8').trim().split('\n'),
      microsoft: existsSync(join(dir, 'microsoft-prod.list')),
      ubuntu: existsSync(join(dir, 'ubuntu.sources')),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('installs once and removes only the Microsoft package sources', { skip }, () => {
  assert.deepEqual(run(0), {
    status: 0,
    calls: ['--filter @app/e2e exec playwright install-deps chromium'],
    microsoft: false,
    ubuntu: true,
  });
});

test('tries again after a failure', { skip }, () => {
  const { status, calls } = run(2);
  assert.equal(status, 0);
  assert.equal(calls.length, 3);
});

test('fails after the third failure', { skip }, () => {
  const { status, calls } = run(3);
  assert.equal(status, 1);
  assert.equal(calls.length, 3);
});
