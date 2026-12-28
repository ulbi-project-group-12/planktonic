// Tests for scripts/integration-changed.mjs (UL-911). Run: `pnpm test:root`.
//
// The path rule is checked directly; the git side runs the script against throwaway repos.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { coversIntegration } from './integration-changed.mjs';

const scriptPath = join(dirname(fileURLToPath(import.meta.url)), 'integration-changed.mjs');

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
 * A repo with `before` committed, then `change` applied and committed.
 *
 * @param {Record<string, string>} before
 * @param {(dir: string) => void} change
 */
function repo(before, change) {
  const dir = mkdtempSync(join(tmpdir(), 'integration-changed-'));
  fixtures.push(dir);
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@example.invalid']);
  git(dir, ['config', 'user.name', 'test']);
  write(dir, before);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'base']);
  change(dir);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'change']);
  return dir;
}

/** @param {Record<string, string>} before @param {(dir: string) => void} change */
function decide(before, change) {
  return execFileSync('node', [scriptPath, 'HEAD^1', 'HEAD'], {
    cwd: repo(before, change),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/** The decision for a change that edits each of `paths`. */
function decideEdit(...paths) {
  const files = (content) => Object.fromEntries(paths.map((path) => [path, content]));
  return decide(files('a\n'), (dir) => write(dir, files('b\n')));
}

/** The decision for a change that moves `from` to `to`. */
function decideMove(from, to) {
  return decide({ [from]: 'export const x = 1;\n' }, (dir) => {
    mkdirSync(dirname(join(dir, to)), { recursive: true });
    git(dir, ['mv', from, to]);
  });
}

describe('coversIntegration', () => {
  it('covers the api, the packages, the setup action and the install files', () => {
    for (const path of [
      'apps/api/src/app.module.ts',
      'apps/api/prisma/migrations/0_init/migration.sql',
      'packages/contracts/src/channel.ts',
      'packages/config/product.ts',
      '.github/actions/setup/action.yml',
      '.github/workflows/ci.yml',
      'scripts/integration-changed.mjs',
      'scripts/e2e-changed.mjs',
      'compose.yaml',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'turbo.json',
      '.nvmrc',
    ]) {
      assert.equal(coversIntegration(path), true, path);
    }
  });

  it('leaves out Markdown under any path, and everything outside the list', () => {
    for (const path of [
      'apps/api/README.md',
      'packages/config/CHANGELOG.MD',
      'apps/web/src/page.tsx',
      'apps/api-old/x.ts',
      'e2e/tests/auth-flow.spec.ts',
      '.github/workflows/staging.yml',
      'scripts/deploy.sh',
      'compose.prod.yml',
    ]) {
      assert.equal(coversIntegration(path), false, path);
    }
  });
});

describe('integration-changed.mjs against git', () => {
  it('says false for a web-only change', () => {
    assert.equal(decideEdit('apps/web/src/page.tsx', 'e2e/tests/a.spec.ts'), 'false');
  });

  it('says true for a contracts-only change', () => {
    assert.equal(decideEdit('packages/contracts/src/channel.ts'), 'true');
  });

  it('says true for a change of ci.yml', () => {
    assert.equal(decideEdit('.github/workflows/ci.yml'), 'true');
  });

  it('says false for a Markdown change of the api', () => {
    assert.equal(decideEdit('apps/api/README.md', 'docs/a.md'), 'false');
  });

  it('counts both the old and the new path of a moved file', () => {
    assert.equal(decideMove('apps/api/src/util.ts', 'tools/util.ts'), 'true');
    assert.equal(decideMove('tools/util.ts', 'apps/api/src/util.ts'), 'true');
  });

  it('exits 2 when git cannot diff', () => {
    const cwd = repo({ 'a.txt': 'a\n' }, (dir) => write(dir, { 'a.txt': 'b\n' }));
    const { status, stdout } = spawnSync('node', [scriptPath, 'no-such-commit', 'HEAD'], {
      cwd,
      encoding: 'utf8',
    });
    assert.equal(status, 2);
    assert.equal(stdout, '');
  });
});
