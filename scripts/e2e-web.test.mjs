import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { webBuildEnv, webMode } from './e2e-run.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('the stand serves next dev unless a build is asked for, and refuses a typo', () => {
  assert.equal(webMode('dev'), 'dev');
  assert.equal(webMode('build'), 'build');
  for (const value of ['built', 'Build', 'true']) assert.throws(() => webMode(value), /E2E_WEB/);
});

test('the web build is a production build with the proxy on, and the stand env is left alone', () => {
  const stand = { NODE_ENV: 'development', API_PORT: '3101', SENTRY_AUTH_TOKEN: 'from-a-shell' };
  assert.deepEqual(webBuildEnv(stand), {
    NODE_ENV: 'production',
    API_PORT: '3101',
    E2E_API_PROXY: 'true',
    SENTRY_AUTH_TOKEN: '',
  });
  // The api and the worker start from this object: they stay in development.
  assert.equal(stand.NODE_ENV, 'development');
});

// The proxy switch belongs to the browser tests. Nothing that builds or runs an image may name it.
test('no image build, stack or release names the proxy switch', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter((path) =>
      /(^|\/)(Dockerfile[^/]*|compose[^/]*\.ya?ml|\.env[^/]*\.example)$|^(\.github|infra)\//u.test(
        path,
      ),
    );
  // The list is not empty by mistake.
  for (const path of ['apps/web/Dockerfile', 'compose.prod.yml', '.github/workflows/release.yml']) {
    assert.ok(tracked.includes(path), path);
  }
  const naming = tracked.filter((path) =>
    readFileSync(`${root}${path}`, 'utf8').includes('E2E_API_PROXY'),
  );
  assert.deepEqual(naming, []);
});
