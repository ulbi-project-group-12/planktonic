// The fallback of staging.yml's manual redeploy, when no successful `ci` run is found for a
// commit of main: did its required checks pass?
//
//   node scripts/staging-green.mjs <required.tsv> <check-runs.tsv>
//
// required: "<context>\t<app id, or empty>" per line. check-runs: "<name>\t<conclusion, or the
// status of an unfinished run>\t<app id>" per line.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Skipped by ci.yml when `e2e-changes` finds nothing for them to test. */
const BROWSER_JOBS = ['e2e', 'e2e-multi'];
const GATE = 'e2e-changes';
/**
 * Jobs that only check their parts: `<parts> (1)` and so on, or plain `<parts>` when skipped.
 */
const SPLIT_JOBS = [
  { job: 'e2e', parts: 'e2e-shard' },
  { job: 'integration', parts: 'integration-shard' },
];

/**
 * @returns {string[]} why the commit is not green; empty when it is
 */
export function notGreen(required, runs) {
  const reasons = required
    .filter(({ context }) => context !== GATE && !BROWSER_JOBS.includes(context))
    .filter(
      ({ context, app }) =>
        !runs.some(
          (run) =>
            run.name === context && run.result === 'success' && (app === '' || run.app === app),
        ),
    )
    .map(({ context }) => `${context} did not pass`);
  // The browser jobs are judged by what ran, not by the list: a failed or unfinished one always
  // refuses, and a commit older than these jobs has none of the three.
  const results = (name) => runs.filter((run) => run.name === name).map((run) => run.result);
  const gate = results(GATE);
  if (gate.some((result) => result !== 'success')) reasons.push(`${GATE}: ${gate.join(', ')}`);
  for (const job of BROWSER_JOBS) {
    const found = results(job);
    const passed = found.every(
      (result) => result === 'success' || (result === 'skipped' && gate.length > 0),
    );
    if (!passed) reasons.push(`${job}: ${found.join(', ')}`);
    else if (found.length === 0 && gate.length > 0) reasons.push(`${job} has no result`);
  }
  // `e2e` and `integration` get their check run only after their parts end. Until then another run
  // of the same commit (the merge queue's) may show one that passed or was skipped, so the parts
  // are judged too, and once a part ran, a skipped job does not count.
  for (const { job, parts } of SPLIT_JOBS) {
    const shards = runs
      .filter((run) => run.name === parts || run.name.startsWith(`${parts} (`))
      .map((run) => run.result);
    const ran = shards.filter((result) => result !== 'skipped');
    if (ran.some((result) => result !== 'success')) reasons.push(`${parts}: ${shards.join(', ')}`);
    else if (ran.length > 0 && results(job).every((result) => result === 'skipped')) {
      reasons.push(`${parts} ran, but ${job} did not`);
    }
  }
  return reasons;
}

/** @param {string} file @param {string[]} keys */
function readTsv(file, keys) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const cells = line.split('\t');
      return Object.fromEntries(keys.map((key, index) => [key, cells[index] ?? '']));
    });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [requiredFile, runsFile] = process.argv.slice(2);
  const required = readTsv(requiredFile, ['context', 'app']);
  const reasons = notGreen(required, readTsv(runsFile, ['name', 'result', 'app']));
  if (reasons.length > 0) {
    console.log(reasons.join('; '));
    process.exit(1);
  }
}
