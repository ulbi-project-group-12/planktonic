import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startHeartbeat } from './worker-heartbeat.js';

let dir: string;
const stops: (() => void)[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'worker-heartbeat-'));
});

afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await rm(dir, { recursive: true, force: true });
});

describe('startHeartbeat', () => {
  it('writes the file at once and keeps rewriting it', async () => {
    const file = join(dir, 'heartbeat');
    stops.push(startHeartbeat(file, () => {}, 50));

    await vi.waitFor(async () => {
      expect(Date.parse(await readFile(file, 'utf8'))).not.toBeNaN();
    });
    const first = (await stat(file)).mtimeMs;
    await vi.waitFor(async () => {
      expect((await stat(file)).mtimeMs).toBeGreaterThan(first);
    });
  });

  it('stops writing once stopped', async () => {
    const file = join(dir, 'heartbeat');
    const stop = startHeartbeat(file, () => {}, 20);
    await vi.waitFor(async () => {
      await stat(file);
    });
    stop();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const after = (await stat(file)).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect((await stat(file)).mtimeMs).toBe(after);
  });

  it('reports a failed write once per failure streak and keeps the worker running', async () => {
    const onError = vi.fn();
    stops.push(startHeartbeat(join(dir, 'missing-dir', 'heartbeat'), onError, 10));
    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalled();
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(onError).toHaveBeenCalledOnce();
  });
});
