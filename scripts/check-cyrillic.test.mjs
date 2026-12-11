// Tests for scripts/check-cyrillic.mjs (UL-457). Run: `pnpm test:root`.
//
// Each case builds a throwaway git repo. The Cyrillic samples are built from code points, so
// this file holds none itself.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const guardPath = join(dirname(fileURLToPath(import.meta.url)), 'check-cyrillic.mjs');

/** A Russian word ("privet"), written as code points. */
const RU = String.fromCodePoint(0x43f, 0x440, 0x438, 0x432, 0x435, 0x442);

/** @type {string[]} */
const fixtures = [];

after(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

/**
 * Build a fixture repo. `tracked` files are `git add`-ed, `untracked` ones are only written.
 *
 * @param {{ tracked?: Record<string, string | Buffer>, untracked?: Record<string, string> }} spec
 */
function makeRepo({ tracked = {}, untracked = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'cyrillic-guard-'));
  fixtures.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const write = (/** @type {Record<string, string | Buffer>} */ files) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
  };
  write(tracked);
  write(untracked);
  if (Object.keys(tracked).length > 0) {
    execFileSync('git', ['add', '--', ...Object.keys(tracked)], { cwd: dir });
  }
  return dir;
}

/** @param {string} dir */
function runGuard(dir) {
  const result = spawnSync(process.execPath, [guardPath, '--root', dir], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('check-cyrillic', () => {
  it('passes a clean tree and reports the counts', () => {
    const dir = makeRepo({ tracked: { 'apps/web/src/a.tsx': 'export const x = 1;\n' } });
    const { status, stdout, stderr } = runGuard(dir);
    assert.equal(status, 0, stderr);
    assert.match(stdout, /1 files clean \(0 .* exempt, 0 binaries skipped\)/);
  });

  it('fails on Cyrillic in code and in a comment and names path:line:column', () => {
    const dir = makeRepo({
      tracked: {
        'apps/web/src/a.tsx': `export const a = 1;\nconst b = '${RU}';\n`,
        'apps/api/src/b.ts': `// ${RU}\nexport {};\n`,
        'packages/contracts/src/c.ts': `/** ok */\n/** ${RU} */\n`,
      },
    });
    const { status, stderr } = runGuard(dir);
    assert.equal(status, 1);
    assert.ok(stderr.includes('apps/web/src/a.tsx:2:12:'), stderr);
    assert.ok(stderr.includes('apps/api/src/b.ts:1:4:'), stderr);
    assert.ok(stderr.includes('packages/contracts/src/c.ts:2:5:'), stderr);
    assert.match(stderr, /3 line\(s\) with Cyrillic/);
  });

  it('fails on an English dictionary and on a Cyrillic file name', () => {
    const dir = makeRepo({
      tracked: {
        'apps/web/messages/en/common.json': `{ "ru": "${RU}" }\n`,
        [`apps/web/src/${RU}.ts`]: 'export {};\n',
      },
    });
    const { status, stderr } = runGuard(dir);
    assert.equal(status, 1);
    assert.ok(stderr.includes('apps/web/messages/en/common.json:1:'), stderr);
    assert.ok(stderr.includes(`apps/web/src/${RU}.ts: Cyrillic in a path`), stderr);
  });

  it('allows dictionaries, tests, fixtures and migrations', () => {
    const line = `// ${RU}\n`;
    const dir = makeRepo({
      tracked: {
        'apps/web/messages/ru/common.json': `{ "hi": "${RU}" }\n`,
        'apps/api/src/core/mail/messages/ru/letter.ts': line,
        'apps/android/app/src/main/res/values-ru/strings.xml': `<string name="a">${RU}</string>\n`,
        'apps/ios/App/Localizable.xcstrings': `{ "ru": "${RU}" }\n`,
        'apps/web/src/a.test.tsx': line,
        'apps/api/src/b.spec.ts': line,
        'apps/api/test/access.e2e-spec.ts': line,
        'apps/api/test/integration/x.int-spec.ts': line,
        'apps/api/test/helpers.ts': line,
        'apps/web/e2e/flow.ts': line,
        'apps/web/src/c.stories.tsx': line,
        'apps/web/src/shared/api-mocks/handlers.ts': line,
        'packages/config/test/fixtures/next/page.tsx': line,
        'packages/contracts/src/__fixtures__/x.ts': line,
        'apps/api/prisma/migrations/20260101_x/migration.sql': `-- ${RU}\n`,
      },
    });
    const { status, stdout, stderr } = runGuard(dir);
    assert.equal(status, 0, stderr);
    assert.match(stdout, /0 files clean \(15 dictionaries, tests, fixtures and migrations exempt/);
  });

  it('matches exempt directories by whole segment, not by substring', () => {
    const line = `// ${RU}\n`;
    const dir = makeRepo({
      tracked: {
        'apps/web/src/contest/a.ts': line,
        'apps/web/src/latest.ts': line,
        'apps/web/src/messages/rus/a.ts': line,
        'apps/web/src/testing/a.ts': line,
        'apps/android/app/src/main/res/values/strings.xml': line,
        'apps/android/app/src/main/res/values-rus/strings.xml': line,
        'apps/ios/App/Localizable.xcstrings.swift': line,
      },
    });
    const { status, stderr } = runGuard(dir);
    assert.equal(status, 1);
    for (const file of ['contest/a.ts', 'latest.ts', 'messages/rus/a.ts', 'testing/a.ts']) {
      assert.ok(stderr.includes(`apps/web/src/${file}:1:`), stderr);
    }
    for (const dir of ['values', 'values-rus']) {
      assert.ok(stderr.includes(`apps/android/app/src/main/res/${dir}/strings.xml:1:`), stderr);
    }
    assert.ok(stderr.includes('apps/ios/App/Localizable.xcstrings.swift:1:'), stderr);
  });

  it('scans apps/ and packages/ only and ignores untracked files', () => {
    const line = `${RU}\n`;
    const dir = makeRepo({
      tracked: { 'docs/notes.md': line, 'tools/demo/walk.mjs': line, 'apps/web/a.ts': 'x\n' },
      untracked: { 'apps/web/scratch.ts': line },
    });
    const { status, stderr } = runGuard(dir);
    assert.equal(status, 0, stderr);
  });

  it('finds every Cyrillic block, not only U+0400..U+04FF', () => {
    // U+0500 (Cyrillic Supplement) and U+1C80 (Extended-C).
    const dir = makeRepo({
      tracked: {
        'apps/web/a.ts': `// ${String.fromCodePoint(0x500)}\n`,
        'apps/web/b.ts': `// ${String.fromCodePoint(0x1c80)}\n`,
      },
    });
    const { status, stderr } = runGuard(dir);
    assert.equal(status, 1);
    assert.ok(stderr.includes('apps/web/a.ts:1:4:'), stderr);
    assert.ok(stderr.includes('apps/web/b.ts:1:4:'), stderr);
  });

  it('skips a binary with a NUL byte and fails a non-UTF-8 text file', () => {
    // "privet" in Windows-1251: no NUL, invalid UTF-8.
    const cp1251 = Buffer.from([0xef, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x0a]);
    const dir = makeRepo({
      tracked: {
        'apps/web/public/font.woff2': Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0xd0, 0xbf]),
        'apps/web/src/legacy.ts': cp1251,
      },
    });
    const { status, stderr } = runGuard(dir);
    assert.equal(status, 1);
    assert.ok(stderr.includes('apps/web/src/legacy.ts: not valid UTF-8'), stderr);
    assert.ok(!stderr.includes('font.woff2'), stderr);
  });

  it('skips a tracked file deleted from the working tree', () => {
    const dir = makeRepo({ tracked: { 'apps/web/a.ts': 'x\n', 'apps/web/gone.ts': 'y\n' } });
    unlinkSync(join(dir, 'apps/web/gone.ts'));
    const { status, stderr } = runGuard(dir);
    assert.equal(status, 0, stderr);
  });

  it('fails closed with exit 2 on a tracked file it cannot read', (t) => {
    if (process.getuid?.() === 0) {
      t.skip('root reads a mode-000 file');
      return;
    }
    if (process.platform === 'win32') {
      t.skip('chmod 0o000 does not make a file unreadable on Windows');
      return;
    }
    const dir = makeRepo({ tracked: { 'apps/web/locked.ts': `// ${RU}\n` } });
    chmodSync(join(dir, 'apps/web/locked.ts'), 0o000);
    const { status, stderr } = runGuard(dir);
    chmodSync(join(dir, 'apps/web/locked.ts'), 0o644);
    assert.equal(status, 2);
    assert.ok(stderr.includes('apps/web/locked.ts: cannot read (EACCES)'), stderr);
  });

  it('fails closed with exit 2 outside a git repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyrillic-guard-nogit-'));
    fixtures.push(dir);
    const { status, stderr } = runGuard(dir);
    assert.equal(status, 2);
    assert.match(stderr, /git ls-files failed/);
  });
});
