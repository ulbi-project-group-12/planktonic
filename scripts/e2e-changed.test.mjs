// Tests for scripts/e2e-changed.mjs (UL-207). Run: `pnpm test:root`.
//
// The path rule is checked directly; the git side runs the script against throwaway repos.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { coversE2e } from './e2e-changed.mjs';

const scriptPath = join(dirname(fileURLToPath(import.meta.url)), 'e2e-changed.mjs');

/** A Cyrillic directory name ("test"), written as code points so this file holds none. */
const RU_DIR = String.fromCodePoint(0x442, 0x435, 0x441, 0x442);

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
 * A repo with `before` committed, then `change` applied and committed. Returns the decision.
 *
 * @param {Record<string, string>} before
 * @param {(dir: string) => void} change
 */
function decide(before, change) {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-changed-'));
  fixtures.push(dir);
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@example.invalid']);
  git(dir, ['config', 'user.name', 'test']);
  // The default the fix must not depend on.
  git(dir, ['config', 'core.quotePath', 'true']);
  write(dir, before);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'base']);
  change(dir);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'change']);
  return execFileSync('node', [scriptPath, 'HEAD^1', 'HEAD'], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

describe('coversE2e', () => {
  it('covers the apps, packages, tests, setup action and install files', () => {
    for (const path of [
      'apps/web/src/page.tsx',
      'packages/contracts/src/channel.ts',
      'e2e/tests/auth-flow.spec.ts',
      '.github/actions/setup/action.yml',
      '.github/workflows/ci.yml',
      'scripts/e2e.mjs',
      'scripts/e2e-run.mjs',
      'scripts/e2e-multi.mjs',
      'compose.yaml',
      '.dockerignore',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'turbo.json',
      '.nvmrc',
      'apps/web/src/stories/intro.mdx',
    ]) {
      assert.equal(coversE2e(path), true, path);
    }
  });

  it('leaves out Markdown under any path, and everything outside the list', () => {
    for (const path of [
      'e2e/README.md',
      'apps/api/README.md',
      'packages/config/CHANGELOG.MD',
      'README.md',
      'docs/adr/0006-channel-event-delivery.md',
      'scripts/deploy.sh',
      '.github/workflows/release.yml',
      'compose.prod.yml',
      'apps-old/x.ts',
      'apps/ios/App/MobileApp.swift',
      'apps/android/app/build.gradle.kts',
    ]) {
      assert.equal(coversE2e(path), false, path);
    }
  });
});

describe('e2e-changed.mjs against git', () => {
  it('says false for a docs-only change', () => {
    const result = decide({ 'e2e/README.md': 'a\n', 'docs/a.md': 'a\n' }, (dir) => {
      write(dir, { 'e2e/README.md': 'b\n', 'docs/a.md': 'b\n' });
    });
    assert.equal(result, 'false');
  });

  it('says true for a code change next to docs', () => {
    const result = decide({ 'e2e/README.md': 'a\n', 'e2e/a.spec.ts': 'a\n' }, (dir) => {
      write(dir, { 'e2e/README.md': 'b\n', 'e2e/a.spec.ts': 'b\n' });
    });
    assert.equal(result, 'true');
  });

  it('matches a non-ASCII path raw, whatever core.quotePath says', () => {
    const result = decide({ 'docs/a.md': 'a\n' }, (dir) => {
      write(dir, { [`e2e/${RU_DIR}/a.spec.ts`]: 'a\n' });
    });
    assert.equal(result, 'true');
  });

  it('counts the old side of a file moved out of a covered path', () => {
    const result = decide({ 'apps/web/src/util.ts': 'export const x = 1;\n' }, (dir) => {
      mkdirSync(join(dir, 'tools'));
      git(dir, ['mv', 'apps/web/src/util.ts', 'tools/util.ts']);
    });
    assert.equal(result, 'true');
  });

  it('says false when nothing covered changed', () => {
    const result = decide({ 'scripts/deploy.sh': 'a\n' }, (dir) => {
      write(dir, { 'scripts/deploy.sh': 'b\n' });
    });
    assert.equal(result, 'false');
  });
});
