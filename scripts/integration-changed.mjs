// Whether a pull request needs the api integration tests (UL-911): the decision of the
// `integration-changes` CI job. A push to main and a merge queue entry always run them.
//
//   node scripts/integration-changed.mjs <base> <head>
//
// Prints `true` or `false` on stdout (the changed paths go to stderr for the log). Exit 2 when
// git cannot diff the two commits: the job fails visibly instead of guessing.
//
// A path counts when it is under one of COVERED_PREFIXES or is one of COVERED_FILES, unless it is
// Markdown. The diff is read as for the browser tests (scripts/e2e-changed.mjs): a moved file
// counts with its old and its new path.
// Zero dependencies: `node:` built-ins only (the job runs it before installing anything).
import { fileURLToPath } from 'node:url';
import { changedPaths } from './e2e-changed.mjs';

/** The api, the workspace packages it builds with, and the setup action. */
export const COVERED_PREFIXES = ['apps/api/', 'packages/', '.github/actions/'];

/** Single files that install or run the suite, or decide whether it runs. */
export const COVERED_FILES = new Set([
  '.github/workflows/ci.yml',
  'scripts/integration-changed.mjs',
  'scripts/e2e-changed.mjs',
  'compose.yaml',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'turbo.json',
  '.nvmrc',
]);

/**
 * @param {string} path a repo-relative path with `/` separators, as git prints it
 * @returns {boolean}
 */
export function coversIntegration(path) {
  if (path.toLowerCase().endsWith('.md')) return false;
  return COVERED_FILES.has(path) || COVERED_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function main() {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) {
    console.error('usage: node scripts/integration-changed.mjs <base> <head>');
    process.exit(2);
  }
  let paths;
  try {
    paths = changedPaths(base, head);
  } catch (error) {
    console.error(`integration-changed: git diff ${base} ${head} failed`, error);
    process.exit(2);
  }
  for (const path of paths) console.error(`${coversIntegration(path) ? '+' : ' '} ${path}`);
  console.log(String(paths.some(coversIntegration)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
