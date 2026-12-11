// Whether a change needs the browser tests (UL-207): the decision of the `e2e-changes` CI job.
//
//   node scripts/e2e-changed.mjs <base> <head>
//
// Prints `true` or `false` on stdout (the changed paths go to stderr for the log). Exit 2 when
// git cannot diff the two commits: the job fails visibly instead of guessing.
//
// A path counts when it is under one of COVERED_PREFIXES or is one of COVERED_FILES, unless it is
// Markdown (docs never change what the browser sees) or belongs to a native app (UL-490: the
// browser run never builds apps/ios or apps/android; scripts/mobile-changed.mjs gates their jobs). The diff is read so that every path counts:
// - `--no-renames`: a file moved out of `apps/` shows both its old and its new path;
// - `-z`: paths come out raw and NUL-separated. Without it a path with non-ASCII characters is
//   quoted and escaped (`"e2e/\320\277..."`, which does not match `e2e/`); `core.quotePath=false`
//   is set as well so the output stays raw even if a later edit drops `-z`.
// Zero dependencies: `node:` built-ins only (the job runs it before installing anything).
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Directories whose files the e2e run builds, starts or executes. */
export const COVERED_PREFIXES = ['apps/', 'packages/', 'e2e/', '.github/actions/'];

/** Single files that install or run the workspace. */
export const COVERED_FILES = new Set([
  'scripts/e2e.mjs',
  'scripts/e2e-run.mjs',
  // The multi-instance stand (UL-197): its runner, the compose file it starts and the image
  // build context rules.
  'scripts/e2e-multi.mjs',
  'compose.yaml',
  '.dockerignore',
  '.github/workflows/ci.yml',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'turbo.json',
  '.nvmrc',
]);

/** Native apps under apps/: the browser run neither builds nor starts them. */
export const EXCLUDED_PREFIXES = ['apps/ios/', 'apps/android/'];

/** @param {string} path */
function isMarkdown(path) {
  return path.toLowerCase().endsWith('.md');
}

/**
 * @param {string} path a repo-relative path with `/` separators, as git prints it
 * @returns {boolean}
 */
export function coversE2e(path) {
  if (isMarkdown(path)) return false;
  if (EXCLUDED_PREFIXES.some((prefix) => path.startsWith(prefix))) return false;
  return COVERED_FILES.has(path) || COVERED_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/**
 * Every path the change touches, old and new sides of a rename alike, raw.
 *
 * @param {string} base
 * @param {string} head
 * @param {string} [cwd]
 * @returns {string[]}
 */
export function changedPaths(base, head, cwd = process.cwd()) {
  const out = execFileSync(
    'git',
    ['-c', 'core.quotePath=false', 'diff', '-z', '--no-renames', '--name-only', base, head],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return out.split('\0').filter((path) => path !== '');
}

function main() {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) {
    console.error('usage: node scripts/e2e-changed.mjs <base> <head>');
    process.exit(2);
  }
  let paths;
  try {
    paths = changedPaths(base, head);
  } catch (error) {
    console.error(`e2e-changed: git diff ${base} ${head} failed`, error);
    process.exit(2);
  }
  for (const path of paths) console.error(`${coversE2e(path) ? '+' : ' '} ${path}`);
  console.log(String(paths.some(coversE2e)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
