import { Logger } from '@nestjs/common';
import { ErrorCode } from 'bullmq';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AI_MAX_SLEEP_MS, sleepAtGate } from './gate-sleep.js';

const NOW = Date.parse('2027-01-01T12:00:00Z');
const asked = { key: 'embed:shared', epoch: '4' };

let warned: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  warned = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(epoch: string | null) {
  const job = {
    id: 'job',
    moveToDelayed: vi.fn(() => Promise.resolve()),
    promote: vi.fn(() => Promise.resolve()),
  };
  const gate = { epoch: vi.fn<(key: string) => Promise<string | null>>().mockResolvedValue(epoch) };
  const sleep = (ms: number, was: typeof asked | null = asked) =>
    sleepAtGate(job, 'token', ms, gate, was);
  return { job, gate, sleep };
}

it('sleeps at most ten minutes at once', async () => {
  const { job, sleep } = setup('4');
  await sleep(60_000);
  await sleep(11 * 3_600_000);

  expect(job.moveToDelayed.mock.calls).toEqual([
    [NOW + 60_000, 'token'],
    [NOW + AI_MAX_SLEEP_MS, 'token'],
  ]);
  expect(job.promote).not.toHaveBeenCalled();
});

it('compares the epoch of the gate it waits for, and none without a gate', async () => {
  const { job, gate, sleep } = setup('5');
  await sleep(60_000);
  expect(gate.epoch).toHaveBeenCalledExactlyOnceWith('embed:shared');
  expect(job.promote).toHaveBeenCalledTimes(1);

  await sleep(60_000, null);
  expect(gate.epoch).toHaveBeenCalledTimes(1);
  expect(job.promote).toHaveBeenCalledTimes(1);
});

it.each([
  ['awake already', ErrorCode.JobNotInState, 0],
  ['gone', ErrorCode.JobNotExist, 0],
  ['not woken for want of Redis', undefined, 1],
])('never fails a job that sleeps; says so when it is %s', async (_name, code, warnings) => {
  const { job, sleep } = setup('5');
  job.promote.mockRejectedValue(Object.assign(new Error('no'), { code }));

  await expect(sleep(11 * 3_600_000)).resolves.toBeUndefined();

  // It asks again after this step at the latest.
  expect(job.moveToDelayed).toHaveBeenCalledExactlyOnceWith(NOW + AI_MAX_SLEEP_MS, 'token');
  expect(warned).toHaveBeenCalledTimes(warnings);
});
