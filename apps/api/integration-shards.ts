// How CI cuts the integration suite into its `--shard=i/n` parts (UL-1131): by the measured time
// of each file, not by their number. The seconds are in integration-times.json next to this file;
// `node scripts/integration-times.mjs <run id>...` renews them (apps/api/AGENTS.md "Tests").
// Old numbers only make the parts less even: every file still runs in exactly one of them.
import { relative, sep } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import times from './integration-times.json' with { type: 'json' };

/** What an unlisted file counts as when the table knows none of the files. */
const FALLBACK_SECONDS = 5;

/**
 * Cuts `paths` into `count` parts of about the same total time: the longest file first, each into
 * the part that is the shortest so far. A file that is not in `seconds` counts as the median of the
 * listed ones; entries of files that are not in `paths` are ignored. The answer depends only on the
 * set of paths and the numbers, so every machine of a CI run computes the same one.
 */
export function splitByTime(
  paths: readonly string[],
  seconds: Readonly<Record<string, number>>,
  count: number,
): { seconds: number; paths: string[] }[] {
  const listed = paths.flatMap((path) => seconds[path] ?? []).sort((a, b) => a - b);
  const middle = listed[Math.floor(listed.length / 2)] ?? FALLBACK_SECONDS;
  const parts = Array.from({ length: count }, () => ({ seconds: 0, paths: [] as string[] }));
  const longestFirst = paths
    .map((path) => ({ path, seconds: seconds[path] ?? middle }))
    // By code units, not by locale: the order of equal times must not differ between machines.
    .sort((a, b) => b.seconds - a.seconds || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const file of longestFirst) {
    // The first of the shortest parts.
    const part = parts.reduce((best, next) => (next.seconds < best.seconds ? next : best));
    part.seconds += file.seconds;
    part.paths.push(file.path);
  }
  return parts;
}

/** Only `--shard` is replaced: the order inside a part stays Vitest's own. */
export class TimeSequencer extends BaseSequencer {
  override shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (!shard) return Promise.resolve(files);
    const byPath = new Map(
      files.map((spec) => [relative(root, spec.moduleId).split(sep).join('/'), spec]),
    );
    // The map would drop one of them, and its tests would run in no part while CI stays green.
    if (byPath.size !== files.length) throw new Error('Two integration specs share a path');
    const part = splitByTime([...byPath.keys()], times, shard.count)[shard.index - 1];
    return Promise.resolve((part?.paths ?? []).flatMap((path) => byPath.get(path) ?? []));
  }
}
