// Cyrillic guard (UL-457). Run from anywhere: `pnpm check:cyrillic` (CI job `lint`).
//
// Rule: Russian text lives in the dictionaries. In the tracked files under apps/ and packages/
// (web, api, contracts, config) a Cyrillic letter is allowed only in
//
// - a dictionary: any path inside a `messages/ru/` directory (apps/web/messages/ru/*.json,
//   apps/api/src/core/mail/messages/ru/*), an Android `res/values-ru/` directory, or an Apple string
//   catalog `*.xcstrings`, which keeps every language of an iOS app in one file (the native apps
//   live in the mobile repository now; the two native rules stay for any native code added here);
// - a test: `*.test.*`, `*.spec.*`, `*.e2e-spec.*`, `*.int-spec.*`, or anything under a
//   `test/`, `tests/`, `__tests__/` or `e2e/` directory;
// - a fixture: `*.stories.*` (Storybook sample data and play tests), or anything under a
//   `fixtures/`, `__fixtures__/`, `api-mocks/` or `api-mocks-node/` directory (MSW sample data);
// - an applied migration under `prisma/migrations/`: Prisma checksums them, so they are never
//   edited after merge.
//
// Everything else, code comments included, is English (docs/i18n.md "Guards"). Docs, .planning
// and tools/ are outside the scan. Paths are matched by segment, so `contest/` is not `test/`.
//
// A file with a NUL byte is a binary (fonts, images) and is skipped; the count is printed so a
// clean run is not read as "every file was read". Any other file must be valid UTF-8: a legacy
// 8-bit encoding would hide Russian text, so it fails.
//
// A tracked file missing from the working tree (deleted, unstaged) or a gitlink directory is
// skipped; any other read error fails closed.
//
// Exit codes: 0 clean, 1 Cyrillic or non-UTF-8 text found (each hit on stderr as
// path:line:column), 2 git cannot list files or a tracked file cannot be read (fail closed,
// never pass). Zero dependencies: `node:` built-ins only.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOTS = ['apps/', 'packages/'];
// Cyrillic, Cyrillic Supplement, Extended-A/B/C: the letters, not just U+0400–U+04FF.
const CYRILLIC = /\p{Script=Cyrillic}/u;
// Android keeps its Russian strings in res/values-ru.
const DICTIONARY_DIRS = [
  ['messages', 'ru'],
  ['res', 'values-ru'],
];
const EXEMPT_DIRS = new Set([
  'test',
  'tests',
  '__tests__',
  'e2e',
  'fixtures',
  '__fixtures__',
  'api-mocks',
  'api-mocks-node',
]);
const EXEMPT_NAME = /\.(test|spec|e2e-spec|int-spec|stories)\.[^/]+$/;
// An Apple string catalog: one JSON file with the English source and the Russian translation.
const DICTIONARY_NAME = /\.xcstrings$/;
const MIGRATIONS = ['prisma', 'migrations'];

/** @param {string} message */
function failClosed(message) {
  console.error(`check-cyrillic: ${message}`);
  process.exit(2);
}

/**
 * Whether `parts` contains `needle` as consecutive directory segments.
 *
 * @param {string[]} parts
 * @param {string[]} needle
 */
function hasSegments(parts, needle) {
  for (let i = 0; i + needle.length <= parts.length; i += 1) {
    if (needle.every((segment, j) => parts[i + j] === segment)) return true;
  }
  return false;
}

/**
 * Whether a path may hold Cyrillic: a dictionary, a test, a fixture or a migration.
 *
 * @param {string} file a git path, `/`-separated
 */
function isExempt(file) {
  const parts = file.split('/');
  const dirs = parts.slice(0, -1);
  const name = parts.at(-1) ?? '';
  return (
    DICTIONARY_DIRS.some((needle) => hasSegments(dirs, needle)) ||
    DICTIONARY_NAME.test(name) ||
    EXEMPT_NAME.test(name) ||
    dirs.some((dir) => EXEMPT_DIRS.has(dir)) ||
    hasSegments(dirs, MIGRATIONS)
  );
}

/** @type {string} */
let root = '';
try {
  const { values } = parseArgs({ options: { root: { type: 'string' } } });
  root = resolve(values.root ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
} catch (error) {
  failClosed(error instanceof Error ? error.message : String(error));
}

/** @type {string[]} */
let files = [];
try {
  files = execFileSync('git', ['-C', root, 'ls-files', '-z', '--', ...ROOTS], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean);
} catch (error) {
  failClosed(`git ls-files failed: ${error instanceof Error ? error.message : String(error)}`);
}

/** @type {string[]} */
const hits = [];
/** @type {string[]} */
const unreadable = [];
let scanned = 0;
let exempt = 0;
let binary = 0;
for (const file of files) {
  if (isExempt(file)) {
    exempt += 1;
    continue;
  }
  if (CYRILLIC.test(file)) hits.push(`${file}: Cyrillic in a path, rename it`);
  /** @type {Buffer} */
  let bytes;
  try {
    bytes = readFileSync(join(root, file));
  } catch (error) {
    // Tracked but absent from the working tree (deleted, unstaged), or a gitlink directory.
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code === 'ENOENT' || code === 'EISDIR') continue;
    // Anything else (permissions, I/O) would hide the file from the scan: fail closed.
    unreadable.push(`${file}: cannot read (${code ?? String(error)})`);
    continue;
  }
  if (bytes.includes(0)) {
    binary += 1;
    continue;
  }
  /** @type {string} */
  let content;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // A legacy 8-bit encoding (Windows-1251, KOI8-R) would hide Russian text from the scan.
    hits.push(`${file}: not valid UTF-8, save it as UTF-8`);
    continue;
  }
  scanned += 1;
  for (const [index, line] of content.split('\n').entries()) {
    const match = CYRILLIC.exec(line);
    if (match) {
      const snippet = line.trim().slice(0, 80);
      hits.push(`${file}:${String(index + 1)}:${String(match.index + 1)}: ${snippet}`);
    }
  }
}

if (unreadable.length > 0) {
  console.error(unreadable.join('\n'));
  failClosed(`${String(unreadable.length)} tracked file(s) could not be read, nothing was passed`);
}
if (hits.length > 0) {
  console.error(hits.join('\n'));
  console.error(
    `check-cyrillic: ${String(hits.length)} line(s) with Cyrillic outside messages/ru, tests and fixtures. ` +
      'UI text goes into the dictionaries (en and ru), comments and server messages are English. See docs/i18n.md "Guards".',
  );
  process.exit(1);
}
console.log(
  `check-cyrillic: ${String(scanned)} files clean (${String(exempt)} dictionaries, tests, fixtures and migrations exempt, ${String(binary)} binaries skipped)`,
);
