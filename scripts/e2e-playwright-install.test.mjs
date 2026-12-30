// node --test --test-reporter=tap scripts/e2e-playwright-install.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./e2e-playwright-install.sh', import.meta.url));
// The script runs only on the Linux runners.
const skip = process.platform === 'win32';

// Seconds: long enough for a fake written just now to have started, on a busy machine too.
const SHORT = '3';

const MIRRORS = [
  'http://azure.archive.ubuntu.com/ubuntu/\tpriority:1',
  'https://archive.ubuntu.com/ubuntu/\tpriority:2',
  'https://security.ubuntu.com/ubuntu/\tpriority:3',
  '',
].join('\n');

/**
 * Runs the script with a fake `pnpm`, a `sudo` that just runs its arguments and a `dpkg` that
 * only notes its call, against a source directory and a mirror list of its own. By default `pnpm`
 * fails `failures` times; `pnpm` replaces that with other shell lines, where `$calls` is the file
 * of its calls and `$dir` the directory.
 */
function run({ failures = 0, args = ['install-deps'], pnpm, limit = '60' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'playwright-install-'));
  const calls = join(dir, 'calls');
  const fake = (name, body) => {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  const body = pnpm ?? `[ "$(wc -l < "$calls")" -gt ${failures} ]`;
  fake('pnpm', `dir="${dir}"\ncalls="${calls}"\necho "$*" >> "$calls"\n${body}`);
  fake('sudo', 'exec "$@"');
  fake('dpkg', `echo "$*" >> "${join(dir, 'dpkg-calls')}"`);
  // A process that `ps` shows under the name dpkg.
  mkdirSync(join(dir, 'busy'));
  symlinkSync('/bin/sleep', join(dir, 'busy', 'dpkg'));
  writeFileSync(join(dir, 'microsoft-prod.list'), 'deb https://packages.microsoft.com/u noble\n');
  writeFileSync(join(dir, 'ubuntu.sources'), 'URIs: mirror+file:/etc/apt/apt-mirrors.txt\n');
  writeFileSync(join(dir, 'mirrors.txt'), MIRRORS);
  const read = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');
  try {
    const { status } = spawnSync('bash', [script, ...args], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        APT_SOURCES_DIR: dir,
        APT_MIRRORS_FILE: join(dir, 'mirrors.txt'),
        ATTEMPT_LIMIT: limit,
        RETRY_DELAY: '0',
      },
      timeout: 60_000,
    });
    return {
      status,
      calls: read('calls').trim().split('\n'),
      microsoft: existsSync(join(dir, 'microsoft-prod.list')),
      ubuntu: existsSync(join(dir, 'ubuntu.sources')),
      mirrors: read('mirrors.txt'),
      dpkg: read('dpkg-calls').trim(),
      child: read('child').trim(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether a process with this id still runs; a zombie does not. */
function runs(pid) {
  const { stdout } = spawnSync('ps', ['-o', 'stat=', '-p', pid], { encoding: 'utf8' });
  return stdout.trim() !== '' && !stdout.trim().startsWith('Z');
}

test('installs once and removes only the Microsoft package sources', { skip }, () => {
  assert.deepEqual(run(), {
    status: 0,
    calls: ['--filter @app/e2e exec playwright install-deps chromium'],
    microsoft: false,
    ubuntu: true,
    mirrors: MIRRORS,
    dpkg: '',
    child: '',
  });
});

test('installs the browsers it is given instead of chromium', { skip }, () => {
  assert.deepEqual(run({ args: ['install', '--with-deps', 'webkit', 'firefox'] }).calls, [
    '--filter @app/e2e exec playwright install --with-deps webkit firefox',
  ]);
  assert.deepEqual(run({ args: ['install', '--with-deps'] }).calls, [
    '--filter @app/e2e exec playwright install --with-deps chromium',
  ]);
});

test('tries again after a failure, each time with the next mirror first', { skip }, () => {
  const { status, calls, mirrors, dpkg } = run({ failures: 2 });
  assert.equal(status, 0);
  assert.equal(calls.length, 3);
  assert.equal(
    mirrors,
    [
      'https://security.ubuntu.com/ubuntu/\tpriority:1',
      'http://azure.archive.ubuntu.com/ubuntu/\tpriority:2',
      'https://archive.ubuntu.com/ubuntu/\tpriority:3',
      '',
    ].join('\n'),
  );
  // Nothing was stopped, so there is nothing to repair.
  assert.equal(dpkg, '');
});

test('fails after the third failure', { skip }, () => {
  const { status, calls } = run({ failures: 3 });
  assert.equal(status, 1);
  assert.equal(calls.length, 3);
});

test('stops a slow attempt with its children, repairs and tries again', { skip }, () => {
  const { status, calls, child, dpkg, mirrors } = run({
    limit: SHORT,
    pnpm: [
      'if [ "$(wc -l < "$calls")" -eq 1 ]; then',
      '  sleep 100 > /dev/null 2>&1 & echo $! > "$dir/child"',
      '  wait',
      'fi',
    ].join('\n'),
  });
  assert.equal(status, 0);
  assert.equal(calls.length, 2);
  assert.match(child, /^\d+$/);
  assert.equal(runs(child), false, 'the child of the stopped attempt is still running');
  assert.equal(dpkg, '--configure -a');
  assert.match(mirrors, /^https:\/\/archive\.ubuntu\.com\/ubuntu\/\tpriority:1\n/);
});

test('gives up when every attempt is slow', { skip }, () => {
  const { status, calls } = run({ limit: SHORT, pnpm: 'exec sleep 40' });
  assert.equal(status, 1);
  assert.equal(calls.length, 3);
});

test('kills an attempt that ignores the polite signal', { skip }, () => {
  const { status, calls, child } = run({
    limit: SHORT,
    pnpm: [
      'if [ "$(wc -l < "$calls")" -eq 1 ]; then',
      `  trap '' TERM`,
      '  sleep 100 > /dev/null 2>&1 & echo $! > "$dir/child"',
      '  wait',
      'fi',
    ].join('\n'),
  });
  assert.equal(status, 0);
  assert.equal(calls.length, 2);
  assert.equal(runs(child), false, 'the child of the stopped attempt is still running');
});

test('lets an attempt over the limit finish once dpkg is installing', { skip }, () => {
  const { status, calls, dpkg } = run({ limit: '5', pnpm: '"$dir/busy/dpkg" 8' });
  assert.equal(status, 0);
  assert.equal(calls.length, 1);
  assert.equal(dpkg, '');
});
