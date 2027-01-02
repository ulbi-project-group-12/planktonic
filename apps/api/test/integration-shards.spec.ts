import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TestSpecification, Vitest } from 'vitest/node';
import { splitByTime, TimeSequencer } from '../integration-shards.js';
import times from '../integration-times.json' with { type: 'json' };

const root = resolve(import.meta.dirname, '..');
const realFiles = readdirSync(resolve(root, 'test/integration'), { recursive: true })
  .map((name) => `test/integration/${String(name).replaceAll('\\', '/')}`)
  .filter((path) => path.endsWith('.int-spec.ts'));

const all = (parts: { paths: string[] }[]) => parts.flatMap((part) => part.paths).sort();

describe('splitByTime', () => {
  it.each([1, 2, 4, 7])('puts every file into exactly one of %i parts', (count) => {
    const parts = splitByTime(realFiles, times, count);
    expect(parts).toHaveLength(count);
    expect(all(parts)).toEqual([...realFiles].sort());
  });

  it('puts the longest first into the shortest part', () => {
    const parts = splitByTime(['a', 'b', 'c', 'd'], { a: 10, b: 9, c: 5, d: 3 }, 2);
    expect(parts).toEqual([
      { seconds: 13, paths: ['a', 'd'] },
      { seconds: 14, paths: ['b', 'c'] },
    ]);
  });

  it('counts an unlisted file as the median and ignores an entry without a file', () => {
    const parts = splitByTime(['a', 'b', 'c', 'new'], { a: 1, b: 4, c: 9, gone: 1000 }, 1);
    expect(parts).toEqual([{ seconds: 18, paths: ['c', 'b', 'new', 'a'] }]);
  });

  it('keeps every file with an empty table', () => {
    const parts = splitByTime(['b', 'a', 'c'], {}, 2);
    expect(parts.map((part) => part.paths)).toEqual([['a', 'c'], ['b']]);
  });

  it('answers the same for any order of the files', () => {
    const parts = splitByTime(realFiles, times, 4);
    expect(splitByTime([...realFiles].reverse(), times, 4)).toEqual(parts);
  });

  it('forecasts four even parts for the real files', () => {
    const seconds = splitByTime(realFiles, times, 4).map((part) => part.seconds);
    expect(Math.max(...seconds) - Math.min(...seconds)).toBeLessThan(90);
  });
});

describe('TimeSequencer', () => {
  const specs = realFiles.map((path) => ({ moduleId: resolve(root, path) }) as TestSpecification);
  const part = (index: number) =>
    new TimeSequencer({ config: { root, shard: { index, count: 4 } } } as Vitest).shard(specs);

  it('gives the four shards all the files, each once, cut by the table', async () => {
    const parts = await Promise.all([1, 2, 3, 4].map(part));
    const ids = parts.map((files) => files.map((spec) => spec.moduleId));
    expect(ids.flat().sort()).toEqual(specs.map((spec) => spec.moduleId).sort());
    expect(ids).toEqual(
      splitByTime(realFiles, times, 4).map((split) => split.paths.map((p) => resolve(root, p))),
    );
  });

  it('refuses two specs with one path instead of dropping one', () => {
    const twice = [...specs, ...specs.slice(0, 1)];
    const sequencer = new TimeSequencer({
      config: { root, shard: { index: 1, count: 4 } },
    } as Vitest);
    expect(() => sequencer.shard(twice)).toThrow('share a path');
  });
});
