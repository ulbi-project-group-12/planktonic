// Tests for scripts/mobile-changed.mjs (UL-490). Run: `pnpm test:root`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { coversApp } from './mobile-changed.mjs';

const scriptPath = join(dirname(fileURLToPath(import.meta.url)), 'mobile-changed.mjs');

/** @type {string[]} */
const fixtures = [];

after(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

/** @param {string} cwd @param {string[]} args */
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** @param {string} dir @param {Record<string, string>} files */
function write(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

/**
 * A repo with `before` committed, then `change` written and committed. Returns the script output.
 *
 * @param {Record<string, string>} before
 * @param {Record<string, string>} change
 */
function decide(before, change) {
  const dir = mkdtempSync(join(tmpdir(), 'mobile-changed-'));
  fixtures.push(dir);
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@example.invalid']);
  git(dir, ['config', 'user.name', 'test']);
  write(dir, before);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'base']);
  write(dir, change);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'change']);
  return execFileSync('node', [scriptPath, 'HEAD^1', 'HEAD'], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

describe('coversApp', () => {
  it('covers each app only for its own directory', () => {
    assert.equal(coversApp('ios', 'apps/ios/project.yml'), true);
    assert.equal(coversApp('android', 'apps/ios/project.yml'), false);
    assert.equal(coversApp('android', 'apps/android/app/build.gradle.kts'), true);
    assert.equal(coversApp('ios', 'apps/android/app/build.gradle.kts'), false);
  });

  it('covers both apps for the shared inputs', () => {
    for (const path of [
      'packages/contracts/src/auth.ts',
      'packages/config/product.ts',
      'apps/api/src/auth/auth.controller.ts',
      'apps/api/package.json',
      'scripts/gen-mobile.mjs',
      'scripts/mobile-changed.mjs',
      'scripts/e2e-changed.mjs',
      '.github/workflows/ci.yml',
    ]) {
      assert.equal(coversApp('ios', path), true, path);
      assert.equal(coversApp('android', path), true, path);
    }
  });

  it('leaves out Markdown and everything else', () => {
    for (const path of [
      'apps/ios/README.md',
      'apps/android/README.MD',
      'apps/web/src/page.tsx',
      'apps/api/src/auth/auth.service.spec.ts',
      'apps/api/test/auth.int-spec.ts',
      'packages/config/eslint.js',
      'apps/iosx/a.swift',
      'README.md',
    ]) {
      assert.equal(coversApp('ios', path), false, path);
      assert.equal(coversApp('android', path), false, path);
    }
  });
});

describe('mobile-changed.mjs against git', () => {
  it('turns on only the app that changed', () => {
    const out = decide({ 'apps/ios/a.swift': 'a\n' }, { 'apps/ios/a.swift': 'b\n' });
    assert.equal(out, 'ios=true\nandroid=false');
  });

  it('turns on both for a contract change', () => {
    const out = decide({ 'docs/a.md': 'a\n' }, { 'packages/contracts/src/a.ts': 'a\n' });
    assert.equal(out, 'ios=true\nandroid=true');
  });

  it('turns on neither for a web or docs change', () => {
    const out = decide(
      { 'apps/web/a.ts': 'a\n', 'apps/android/README.md': 'a\n' },
      { 'apps/web/a.ts': 'b\n', 'apps/android/README.md': 'b\n' },
    );
    assert.equal(out, 'ios=false\nandroid=false');
  });
});
