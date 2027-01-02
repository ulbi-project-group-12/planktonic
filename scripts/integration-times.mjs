// Renews the seconds per integration spec that CI cuts its parts by (UL-1131).
//
//   node scripts/integration-times.mjs <run id> [<run id>...]
//
// Takes green `ci` runs (`gh run list --workflow ci.yml --branch main --status success`; three or
// more even out a slow runner) and reads the logs of their `integration-shard` jobs with `gh`. A
// file takes the time from the line of the file before it to its own, so its imports count too.
// The median over the runs is written for each file that exists here.
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';

const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 2 ** 28 });
const api = new URL('../apps/api/', import.meta.url);

const samples = new Map();
for (const run of process.argv.slice(2)) {
  const { jobs } = JSON.parse(gh('run', 'view', run, '--json', 'jobs'));
  for (const job of jobs.filter((entry) => entry.name.startsWith('integration-shard'))) {
    let previous;
    for (const line of gh('run', 'view', '--job', String(job.databaseId), '--log').split('\n')) {
      // The colours of the reporter: a newer `gh` prints the escape as the two characters `^[`.
      // eslint-disable-next-line no-control-regex -- the older one keeps the escape itself
      const plain = line.replace(/(?:\^\[|\u001b)\[[0-9;]*m/g, '');
      const match = /(\d{4}-\d\d-\d\dT[\d:.]+Z) +(?:(RUN) |\S (test\/\S+\.int-spec\.ts) \()/.exec(
        plain,
      );
      if (!match) continue;
      const [, stamp, , file] = match;
      const now = Date.parse(stamp);
      if (file && previous) samples.set(file, [...(samples.get(file) ?? []), now - previous]);
      previous = now;
    }
  }
}
if (samples.size === 0) {
  console.error('No file times found: give the ids of runs that ran the integration tests.');
  process.exit(1);
}

const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
const table = [...samples.keys()]
  .filter((file) => existsSync(new URL(file, api)))
  .sort()
  .map((file) => [file, Math.round(median(samples.get(file)) / 100) / 10]);
writeFileSync(
  new URL('integration-times.json', api),
  `${JSON.stringify(Object.fromEntries(table), null, 2)}\n`,
);
console.log(`${table.length} files written`);
