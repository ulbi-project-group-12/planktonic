// UL-848: who is woken by a release and by raised limits. On a real queue:
// test/integration/ai-gate-release.int-spec.ts.
import { Logger } from '@nestjs/common';
import { ErrorCode, type Job, type Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingKey } from '../../core/settings/settings.registry.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import { AI_LINE_WAKE_MS, AI_WAKE_RETRY_MS, AiGateWaiters } from './ai-gate-waiters.js';
import type { ProviderGate } from './provider-gate.js';

const NOW = Date.parse('2027-01-01T12:00:00Z');
const LIMITS = { rpm: 20, rpd: 1000, backgroundShare: 0.3 };

/** What BullMQ throws for a job that is not where it was. */
const moved = (code: ErrorCode) => Object.assign(new Error('moved'), { code });

function sleeper(id: string, change: Partial<Job> = {}): Job {
  return {
    id,
    data: { requestId: id },
    timestamp: 0,
    attemptsStarted: 1,
    attemptsMade: 0,
    promote: () => Promise.resolve(),
    ...change,
  } as Job;
}

function setup(jobs: { requests?: Job[]; summaries?: Job[]; index?: Job[] } = {}) {
  const woken: string[] = [];
  const queue = (list: Job[] = []) => {
    for (const job of list) {
      const promote = job.promote.bind(job);
      job.promote = async () => {
        await promote();
        woken.push(job.id!);
      };
    }
    return {
      getRanges: vi.fn(() => Promise.resolve([...list.map(({ id }) => id!), 'removed'])),
      getJob: (id: string) => Promise.resolve(list.find((job) => job.id === id)),
    };
  };
  const values = { 'ai.shared_limits': LIMITS };
  const settings = settingsStub(values);
  let listener: (keys: ReadonlySet<SettingKey>) => void = () => undefined;
  const stop = vi.fn();
  vi.spyOn(settings, 'onChange').mockImplementation((added) => {
    listener = added;
    return stop;
  });
  const gate = {
    askAgain: vi.fn<(key: string) => Promise<void>>().mockResolvedValue(),
    release: vi.fn(),
    peek: vi.fn(() => Promise.resolve<object>({ allowed: true })),
  };
  const queues = [queue(jobs.requests), queue(jobs.summaries), queue(jobs.index)] as const;
  const waiters = new AiGateWaiters(
    gate as unknown as ProviderGate,
    settings,
    ...(queues as unknown as [Queue, Queue, Queue]),
  );
  waiters.onApplicationBootstrap();
  const change = async (limits: Partial<typeof LIMITS>, key: SettingKey = 'ai.shared_limits') => {
    values['ai.shared_limits'] = { ...values['ai.shared_limits'], ...limits };
    listener(new Set([key]));
    await vi.advanceTimersByTimeAsync(0);
  };
  return { waiters, woken, gate, queues, change, stop };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('AiGateWaiters.wake', () => {
  const jobs = () => ({
    requests: [sleeper('request')],
    summaries: [sleeper('summary')],
    index: [sleeper('index')],
  });

  it('wakes the queues of the gate named, and a request of an older worker for both', async () => {
    const chat = setup(jobs());
    await expect(chat.waiters.wake('chat:shared')).resolves.toBe(2);
    expect(chat.woken).toEqual(['request', 'summary']);

    const embed = setup(jobs());
    await expect(embed.waiters.wake('embed:shared')).resolves.toBe(2);
    expect(embed.woken).toEqual(['request', 'index']);
  });

  it('wakes the oldest first, also over a thousand', async () => {
    const requests = Array.from({ length: 1_050 }, (_, i) =>
      sleeper(`r${String(i)}`, { timestamp: 2_000 - i }),
    );
    const { waiters, woken } = setup({ requests });

    await expect(waiters.wake('chat:shared')).resolves.toBe(1_050);
    expect(woken[0]).toBe('r1049');
    expect(woken.at(-1)).toBe('r0');
  });

  it('leaves jobs that wait for something else', async () => {
    const { waiters, woken } = setup({
      requests: [
        sleeper('models', { data: { requestId: 'models', gate: { key: null } } }),
        sleeper('chat', { data: { requestId: 'chat', gate: { key: 'chat:shared' } } }),
        sleeper('own', { data: { requestId: 'own', gate: { key: 'chat:ws:1' } } }),
        sleeper('embed', { data: { requestId: 'embed', gate: { key: 'embed:shared' } } }),
      ],
      index: [
        sleeper('more-changes', { attemptsStarted: 0 }),
        sleeper('first-retry', { attemptsStarted: 1, attemptsMade: 1 }),
      ],
    });

    await expect(waiters.wake('embed:shared')).resolves.toBe(1);
    expect(woken).toEqual(['embed']);
    await expect(waiters.wake('chat:shared')).resolves.toBe(1);
    expect(woken).toEqual(['embed', 'chat']);
  });

  it('goes on past a job that woke or went away meanwhile, and no other error', async () => {
    const failing = (error: Error) => sleeper('gone', { promote: () => Promise.reject(error) });
    for (const code of [ErrorCode.JobNotInState, ErrorCode.JobNotExist]) {
      const { waiters, woken } = setup({ requests: [failing(moved(code)), sleeper('next')] });
      await expect(waiters.wake('chat:shared')).resolves.toBe(1);
      expect(woken).toEqual(['next']);
    }
    const { waiters } = setup({ requests: [failing(new Error('Connection is closed.'))] });
    await expect(waiters.wake('chat:shared')).rejects.toThrow('Connection is closed.');
  });
});

describe('AiGateWaiters and the setting ai.shared_limits', () => {
  it.each([{ rpm: 21 }, { rpd: 1001 }, { backgroundShare: 0.5 }])(
    'wakes the jobs when it is raised to %o, and leaves the pause',
    async (limits) => {
      const { change, gate, woken, queues } = setup({ requests: [sleeper('request')] });
      await change(limits);

      expect(woken).toEqual(['request']);
      expect(gate.askAgain).toHaveBeenCalledExactlyOnceWith('chat:shared');
      // First the epoch, then the list: `sleepAtGate` counts on it.
      expect(gate.askAgain.mock.invocationCallOrder[0]).toBeLessThan(
        queues[0].getRanges.mock.invocationCallOrder[0]!,
      );
      expect(gate.release).not.toHaveBeenCalled();
    },
  );

  it('wakes nobody when it is lowered or something else changes, and compares with the last', async () => {
    const { change, gate } = setup({ requests: [sleeper('request')] });
    await change({ rpm: 5, rpd: 10 });
    await change({}, 'ai.enabled');
    expect(gate.askAgain).not.toHaveBeenCalled();

    await change({ rpm: 6 });
    expect(gate.askAgain).toHaveBeenCalledTimes(1);
  });

  it('tries again while Redis is away, and stops with the process', async () => {
    const { change, gate, woken, waiters, stop } = setup({ requests: [sleeper('request')] });
    gate.askAgain.mockRejectedValue(new Error('Redis is away'));
    await change({ rpm: 30 });
    await vi.advanceTimersByTimeAsync(AI_WAKE_RETRY_MS);
    expect(gate.askAgain).toHaveBeenCalledTimes(2);
    expect(woken).toEqual([]);

    gate.askAgain.mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(AI_WAKE_RETRY_MS);
    expect(woken).toEqual(['request']);
    await vi.advanceTimersByTimeAsync(10 * AI_WAKE_RETRY_MS);
    expect(gate.askAgain).toHaveBeenCalledTimes(3);

    gate.askAgain.mockRejectedValue(new Error('Redis is away'));
    await change({ rpm: 40 });
    waiters.onApplicationShutdown();
    await vi.advanceTimersByTimeAsync(10 * AI_WAKE_RETRY_MS);
    expect(gate.askAgain).toHaveBeenCalledTimes(4);
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe('AiGateWaiters.wakeWorkspace (UL-950)', () => {
  const waiting = { requests: ['request', 'gone'], summaries: ['token'] };

  it('wakes the requests and the summaries that sleep, and no first retry', async () => {
    const { waiters, woken } = setup({
      requests: [sleeper('request'), sleeper('other')],
      summaries: [sleeper('sum-token'), sleeper('sum-other')],
    });
    await waiters.wakeWorkspace(waiting);
    expect(woken).toEqual(['request', 'sum-token']);

    const retry = setup({
      requests: [sleeper('request', { attemptsStarted: 1, attemptsMade: 1 })],
    });
    await retry.waiters.wakeWorkspace(waiting);
    expect(retry.woken).toEqual([]);
  });

  it('never throws', async () => {
    const broken = sleeper('request');
    broken.promote = () => Promise.reject(new Error('Connection is closed.'));
    const { waiters } = setup({ requests: [broken] });

    await expect(waiters.wakeWorkspace(waiting)).resolves.toBeUndefined();
  });
});

describe('AiGateWaiters.lineShortened', () => {
  const jobs = () => ({ requests: [sleeper('request')], summaries: [sleeper('summary')] });

  it('wakes the requests once for many cancels, also for one that comes after', async () => {
    const { waiters, woken, gate, queues } = setup(jobs());
    for (let i = 0; i < 100; i += 1) waiters.lineShortened();
    expect(gate.askAgain).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(AI_LINE_WAKE_MS);
    expect(woken).toEqual(['request']);
    expect(gate.askAgain).toHaveBeenCalledTimes(1);
    expect(gate.askAgain.mock.invocationCallOrder[0]).toBeLessThan(
      queues[0].getRanges.mock.invocationCallOrder[0]!,
    );

    waiters.lineShortened();
    await vi.advanceTimersByTimeAsync(10 * AI_LINE_WAKE_MS);
    expect(gate.askAgain).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['day', 0],
    ['cooldown', 0],
    ['minute', 1],
  ])('with the gate closed for %s wakes %i times', async (reason, times) => {
    const { waiters, gate } = setup(jobs());
    gate.peek.mockResolvedValue({ allowed: false, reason, retryInMs: 1 });
    waiters.lineShortened();
    await vi.advanceTimersByTimeAsync(AI_LINE_WAKE_MS);
    expect(gate.askAgain).toHaveBeenCalledTimes(times);
  });

  it('tries again when Redis was away, and not after the stop', async () => {
    const { waiters, gate, woken } = setup(jobs());
    gate.peek.mockRejectedValueOnce(new Error('Redis is away'));
    waiters.lineShortened();
    await vi.advanceTimersByTimeAsync(2 * AI_LINE_WAKE_MS);
    expect(woken).toEqual(['request']);

    waiters.lineShortened();
    waiters.onApplicationShutdown();
    waiters.lineShortened();
    await vi.advanceTimersByTimeAsync(2 * AI_LINE_WAKE_MS);
    expect(gate.askAgain).toHaveBeenCalledTimes(1);
  });

  it('starts no timer once the process stops', async () => {
    const { waiters, gate } = setup(jobs());
    waiters.onApplicationShutdown();
    waiters.lineShortened();
    await vi.advanceTimersByTimeAsync(2 * AI_LINE_WAKE_MS);
    expect(gate.peek).not.toHaveBeenCalled();
  });
});
