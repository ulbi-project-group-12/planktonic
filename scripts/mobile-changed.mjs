// Whether a change needs the native app jobs (UL-490): the decision of the `mobile-changes` CI job.
//
//   node scripts/mobile-changed.mjs <base> <head>
//
// Prints `ios=<true|false>` and `android=<true|false>` on stdout, one per line, ready for
// $GITHUB_OUTPUT (the changed paths go to stderr for the log). Exit 2 when git cannot diff the two
// commits: the job fails visibly instead of guessing.
//
// A job-level gate, never a workflow path filter (see the header of .github/workflows/ci.yml).
// Each app counts a path when it is under one of its prefixes or is one of the shared files, unless
// it is Markdown or an API test. The shared inputs are everything both jobs read outside their own
// directory: the product name (both builds read packages/config/product.ts), the API source the
// OpenAPI document is exported from and the contracts it uses (the generated clients must match it,
// UL-491), the generator script, this rule and the workflow itself. A new input that lives elsewhere must be added
// here. The diff is read as in scripts/e2e-changed.mjs (raw paths, both sides of a rename).
// Zero dependencies: `node:` built-ins only (the job runs it before installing anything).
import { fileURLToPath } from 'node:url';
import { changedPaths } from './e2e-changed.mjs';

/** Inputs of both native builds outside their own directories. */
export const SHARED_PREFIXES = ['packages/contracts/', 'apps/api/src/'];
export const SHARED_FILES = new Set([
  'packages/config/product.ts',
  'apps/api/package.json',
  'scripts/gen-mobile.mjs',
  'scripts/mobile-changed.mjs',
  'scripts/e2e-changed.mjs',
  '.github/workflows/ci.yml',
]);

/** @type {Record<'ios' | 'android', string>} */
export const APP_PREFIXES = { ios: 'apps/ios/', android: 'apps/android/' };

/**
 * @param {'ios' | 'android'} app
 * @param {string} path a repo-relative path with `/` separators, as git prints it
 * @returns {boolean}
 */
export function coversApp(app, path) {
  if (path.toLowerCase().endsWith('.md')) return false;
  // API tests never change the exported OpenAPI document.
  if (path.startsWith('apps/api/') && /\.(spec|int-spec|e2e-spec|test)\.ts$/.test(path))
    return false;
  return (
    path.startsWith(APP_PREFIXES[app]) ||
    SHARED_FILES.has(path) ||
    SHARED_PREFIXES.some((prefix) => path.startsWith(prefix))
  );
}

function main() {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) {
    console.error('usage: node scripts/mobile-changed.mjs <base> <head>');
    process.exit(2);
  }
  let paths;
  try {
    paths = changedPaths(base, head);
  } catch (error) {
    console.error(`mobile-changed: git diff ${base} ${head} failed`, error);
    process.exit(2);
  }
  for (const path of paths) {
    const marks = ['ios', 'android'].map((app) => (coversApp(app, path) ? app[0] : ' ')).join('');
    console.error(`${marks} ${path}`);
  }
  console.log(`ios=${String(paths.some((path) => coversApp('ios', path)))}`);
  console.log(`android=${String(paths.some((path) => coversApp('android', path)))}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
