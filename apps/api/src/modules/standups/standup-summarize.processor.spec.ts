// What the worker does around the one model call of a summary (UL-407): waits, failures, stops. The
// rows, the answers and the rights are tested on a real database in standup-summary.int-spec.ts.
import { DelayedError, type Job } from 'bullmq';
import { APIConnectionTimeoutError, InternalServerError } from 'openai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OWN_SLOT_WAIT_MS } from '../ai/ai-chat-gate.js';
import { AI_GENERATION_TIMEOUT_MS } from '../ai/ai-priority.js';
import type { AiChainRequest } from '../ai/ai-model-chain.js';
import { AiTokensSpentError } from '../ai/ai-failure.js';
import { AiSwitchUnknownError } from '../ai/ai-switch.js';
import { AI_ABORT_GRACE_MS } from '../ai/until-aborted.js';
import { AiTokenBudgetStub } from '../ai/ai-token-budget.testing.js';
import { ProviderGateBusyError, ProviderGateUnavailableError } from '../ai/provider-gate.js';
import { StandupSummarizeProcessor } from './standup-summarize.processor.js';
import {
  STANDUP_SUMMARY_LAST_START_MS,
  STANDUP_SUMMARY_MAX_WAIT_MS,
  STANDUP_SUMMARY_SWEEP_JOB,
  type StandupSummaryJob,
} from './standup-summary-job.js';

const SECRET = 'words of the answer';
const NOW = new Date('2026-12-10T10:00:00.000Z');
const data: StandupSummaryJob = { runId: 'run', runToken: 'token' };
const good = {
  data: { progress: [{ text: 'Done', sources: [1] }], blockers: [], helpNeeded: [] },
  ...{ model: 'm', tokensIn: 70, tokensOut: 30 },
};

function setup() {
  const row = {
    ...data,
    status: 'PENDING',
    requestedById: 'ada',
    requestedAt: NOW,
    startedAt: null as Date | null,
    ...{ sections: null, sources: [], generatedAt: null, errorCode: null },
    ...{ tokensIn: 0, tokensOut: 0 },
    run: {
      localDate: '2026-12-10',
      threadRoot: { channelId: 'channel' },
      config: {
        projectId: 'project',
        project: { workspaceId: 'workspace', workspace: { aiSettings: null as object | null } },
      },
    },
  };
  const repository = {
    find: vi.fn(() => Promise.resolve(row)),
    listAnswers: vi.fn(() =>
      Promise.resolve([{ messageId: 'message', version: 3, author: 'Ada', text: SECRET }]),
    ),
    claim: vi.fn(() => Promise.resolve(true)),
    putBack: vi.fn(() => Promise.resolve(true)),
    isRunning: vi.fn(() => Promise.resolve(true)),
    fail: vi.fn(() => Promise.resolve(true)),
    drop: vi.fn(() => Promise.resolve(true)),
    endOverdue: vi.fn<(before: Date, runId?: string) => Promise<object[]>>(() =>
      Promise.resolve([]),
    ),
    findOwnProvider: vi.fn<() => Promise<object | null>>(() => Promise.resolve(null)),
    store: vi.fn(() => Promise.resolve('stored' as 'stored' | 'changed' | 'lost')),
  };
  const access = { can: vi.fn(() => Promise.resolve(true)) };
  const sent: string[] = [];
  /** What the provider does with a request that was let through. */
  const provider = vi.fn<(request: AiChainRequest<unknown>) => Promise<unknown>>(() =>
    Promise.resolve(good),
  );
  /** The chain's first step: it picks who answers and counts the request there. */
  const choose = vi.fn<(request: AiChainRequest<unknown>) => Promise<void>>(() =>
    Promise.resolve(),
  );
  /** What the chain does between `beforeSend` and the call: its own last look. */
  const lastLook = vi.fn(() => Promise.resolve());
  const chain = {
    chat: vi.fn(async (request: AiChainRequest<unknown>) => {
      await choose(request);
      await request.beforeSend();
      await lastLook();
      const { messages } = request;
      sent.push(JSON.stringify(typeof messages === 'function' ? messages() : messages));
      return provider(request);
    }),
  };
  const gate = {
    peek: vi.fn(() => Promise.resolve<object>({ allowed: true })),
    epoch: vi.fn<(key: string) => Promise<string>>().mockResolvedValue('0'),
  };
  const promote = vi.fn(() => Promise.resolve());
  const settings = { enabled: true, fresh: true };
  const publishToPeople = vi.fn(() => Promise.resolve());
  const budget = new AiTokenBudgetStub();
  const upsertJobScheduler = vi.fn(() => Promise.resolve());
  const processor = new StandupSummarizeProcessor(
    repository as never,
    access as never,
    chain as never,
    gate as never,
    {
      get: () => settings.enabled,
      isFresh: () => settings.fresh,
      ensureFresh: () => Promise.resolve(),
    } as never,
    budget,
    { publishToPeople } as never,
    { upsertJobScheduler } as never,
  );
  const logged: unknown[] = [];
  const logger = (processor as unknown as { logger: { warn: (text: unknown) => void } }).logger;
  vi.spyOn(logger, 'warn').mockImplementation((text) => void logged.push(text));
  const moveToDelayed = vi.fn<(until: number, token?: string) => Promise<void>>(() =>
    Promise.resolve(),
  );
  const run = (attemptsMade = 0) =>
    processor.process(
      {
        data,
        attemptsMade,
        opts: { attempts: 2 },
        moveToDelayed,
        promote,
      } as unknown as Job<StandupSummaryJob>,
      'lock',
    );
  const sweep = () => processor.process({ name: STANDUP_SUMMARY_SWEEP_JOB, data: {} } as never);
  const ended = () => repository.fail.mock.calls.map((call: unknown[]) => call[1]);
  const events = () =>
    publishToPeople.mock.calls.map((call: unknown[]) => (call[2] as { status: string }).status);
  return {
    ...{ row, repository, access, choose, provider, sent, gate, settings, publishToPeople },
    ...{
      promote,
      logged,
      moveToDelayed,
      run,
      sweep,
      ended,
      events,
      budget,
      processor,
      upsertJobScheduler,
      lastLook,
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

const down = () => new InternalServerError(500, undefined, SECRET, new Headers());

describe('StandupSummarizeProcessor (UL-407)', () => {
  it('stores the checked sections with the versions it sent', async () => {
    const t = setup();
    await expect(t.run()).resolves.toBe('READY');
    expect(t.repository.store).toHaveBeenCalledWith(
      expect.objectContaining(data),
      'channel',
      {
        sections: good.data,
        sources: [{ messageId: 'message', messageVersion: 3, n: 1 }],
        at: NOW,
      },
      { model: 'm', tokensIn: 70, tokensOut: 30 },
    );
    expect(t.events()).toEqual(['READY']);
  });

  it('stores the answers that did not fit without a number', async () => {
    const t = setup();
    const answers = Array.from({ length: 400 }, (_, i) => ({
      ...{ messageId: `message-${String(i)}`, version: 1, author: 'Ada', text: 'x'.repeat(500) },
    }));
    t.repository.listAnswers.mockResolvedValue(answers);
    await expect(t.run()).resolves.toBe('READY');
    const [, , { sources }] = t.repository.store.mock.calls[0] as unknown as [
      unknown,
      unknown,
      { sources: { n: number | null }[] },
    ];
    expect(sources).toHaveLength(400);
    expect(sources[0]?.n).toBe(1);
    expect(sources.at(-1)?.n).toBeNull();
  });

  it('does nothing for a row that is not its own', async () => {
    const t = setup();
    for (const other of [{ runToken: 'other' }, { status: 'READY' }]) {
      t.repository.find.mockResolvedValueOnce({ ...t.row, ...other });
      await expect(t.run()).resolves.toBe('SKIPPED');
    }
    t.repository.find.mockResolvedValueOnce(null as never);
    await expect(t.run()).resolves.toBe('SKIPPED');
    t.repository.claim.mockResolvedValueOnce(false);
    await expect(t.run()).resolves.toBe('SKIPPED');
    expect(t.sent).toEqual([]);
    expect(t.repository.fail).not.toHaveBeenCalled();
  });

  it('ends a start whose earlier run died, without a second call', async () => {
    const t = setup();
    t.row.startedAt = NOW;
    await expect(t.run()).resolves.toBe('ERROR');
    expect(t.ended()).toEqual(['ai.generation_failed']);
    expect(t.sent).toEqual([]);
    expect(t.events()).toEqual(['ERROR']);
  });

  it.each([
    ['before the claim', false],
    ['when the call takes the last place', true],
  ])('waits for a closed gate without spending an attempt: %s', async (_when, late) => {
    const t = setup();
    if (late)
      t.provider.mockRejectedValue(
        new ProviderGateBusyError({ reason: 'minute', retryInMs: 30_000 }),
      );
    else t.gate.peek.mockResolvedValue({ allowed: false, reason: 'minute', retryInMs: 30_000 });

    // Also in its last attempt: a wait is not a failure.
    await expect(t.run(1)).rejects.toBeInstanceOf(DelayedError);

    const [until, token] = t.moveToDelayed.mock.calls[0]!;
    expect(until - NOW.getTime()).toBeGreaterThanOrEqual(30_000);
    expect(until - NOW.getTime()).toBeLessThan(31_000);
    expect(token).toBe('lock');
    expect(t.repository.fail).not.toHaveBeenCalled();
    expect(t.repository.putBack).toHaveBeenCalledTimes(late ? 1 : 0);
  });

  it('wakes itself when the gate was released before it slept (UL-848)', async () => {
    const t = setup();
    t.gate.peek.mockResolvedValue({ allowed: false, reason: 'day', retryInMs: 9e6 });
    await expect(t.run()).rejects.toBeInstanceOf(DelayedError);
    expect(t.promote).not.toHaveBeenCalled();

    t.gate.epoch.mockResolvedValueOnce('0').mockResolvedValue('1');
    await expect(t.run()).rejects.toBeInstanceOf(DelayedError);
    expect(t.promote).toHaveBeenCalledTimes(1);
    expect(t.moveToDelayed).toHaveBeenCalledTimes(2);
    // In each run before the gate is asked, and once the job sleeps.
    expect(t.gate.epoch.mock.calls).toEqual(Array.from({ length: 4 }, () => ['chat:shared']));
  });

  it('wakes no later than its start may begin, and then ends', async () => {
    const t = setup();
    t.gate.peek.mockResolvedValue({ allowed: false, reason: 'day', retryInMs: 9e6 });
    await expect(t.run()).rejects.toBeInstanceOf(DelayedError);
    // In steps of at most ten minutes (UL-848).
    const step = t.moveToDelayed.mock.calls[0]![0];
    expect(step).toBe(NOW.getTime() + 600_000);
    vi.setSystemTime(step);
    await expect(t.run()).rejects.toBeInstanceOf(DelayedError);
    const until = t.moveToDelayed.mock.calls[1]![0];
    expect(until).toBe(NOW.getTime() + STANDUP_SUMMARY_LAST_START_MS + 1);

    vi.setSystemTime(until);
    await expect(t.run()).resolves.toBe('ERROR');
    expect(t.ended()).toEqual(['ai.queue_timeout']);
    expect(t.sent).toEqual([]);
  });

  it('waits while nobody knows the switch, before the claim and right before the call', async () => {
    const t = setup();
    t.settings.fresh = false;
    await expect(t.run(1)).rejects.toBeInstanceOf(DelayedError);
    expect(t.repository.claim).not.toHaveBeenCalled();

    t.settings.fresh = true;
    t.access.can.mockImplementation(() => {
      t.settings.fresh = false;
      return Promise.resolve(true);
    });
    await expect(t.run(1)).rejects.toBeInstanceOf(DelayedError);
    expect(t.repository.putBack).toHaveBeenCalledTimes(1);
    expect(t.sent).toEqual([]);
  });

  it('waits for free in its second attempt too, when nothing was sent in it', async () => {
    const t = setup();
    Object.assign(t.row, { tokensIn: 5, tokensOut: 2 });
    t.access.can.mockImplementation(() => {
      t.settings.fresh = false;
      return Promise.resolve(true);
    });
    await expect(t.run(1)).rejects.toBeInstanceOf(DelayedError);
    expect(t.sent).toEqual([]);
  });

  /** The chain asks for leave to send to its next model, and the switch is not known any more. */
  const nextModel = async (t: Setup, request: AiChainRequest<unknown>) => {
    t.settings.fresh = false;
    return request.beforeSend().then(
      () => new Error('was let through'),
      (error: unknown) => error,
    );
  };
  const unmetered = (cause: unknown, final = false) =>
    new AiTokensSpentError('m', 0, 0, { cause, final, unmetered: true });
  const busy = () => new ProviderGateBusyError({ reason: 'cooldown', retryInMs: 1_000 });

  it.each<[string, (t: Setup, request: AiChainRequest<unknown>) => Promise<unknown>]>([
    [
      'the first model timed out, then nobody knew the switch',
      async (t, request) => unmetered(await nextModel(t, request)),
    ],
    ['the first model was down, then nobody knew the switch', nextModel],
    [
      'the first model timed out, then our key was paused',
      () => Promise.resolve(unmetered(busy())),
    ],
  ])('spends an attempt once a model was called: %s', async (_what, failure) => {
    const t = setup();
    t.provider.mockImplementation(async (request) => {
      throw await failure(t, request);
    });
    await expect(t.run(0)).rejects.toThrow('retrying');
    t.settings.fresh = true;
    await expect(t.run(1)).resolves.toBe('ERROR');
    expect(t.moveToDelayed).not.toHaveBeenCalled();
    expect(t.ended()).toEqual(['ai.generation_failed']);
    expect(t.sent).toHaveLength(2);
  });

  it('does not ask again after a bad answer without usage, when nobody knows the switch', async () => {
    const t = setup();
    t.provider.mockImplementation(async (request) => {
      throw unmetered(await nextModel(t, request), true);
    });
    await expect(t.run(0)).resolves.toBe('ERROR');
    expect(t.moveToDelayed).not.toHaveBeenCalled();
    expect(t.repository.putBack).not.toHaveBeenCalled();
    expect(t.sent).toHaveLength(1);
  });

  it('sends nothing once the switch went off, the right was lost or the row was taken', async () => {
    const off = setup();
    off.access.can.mockImplementation(() => {
      off.settings.enabled = false;
      return Promise.resolve(true);
    });
    await expect(off.run()).resolves.toBe('ERROR');
    expect(off.ended()).toEqual(['ai.disabled']);

    const lost = setup();
    lost.access.can.mockResolvedValue(false);
    await expect(lost.run()).resolves.toBe('ERROR');
    expect(lost.ended()).toEqual(['ai.generation_failed']);

    const taken = setup();
    taken.repository.isRunning.mockResolvedValue(false);
    await expect(taken.run()).resolves.toBe('SKIPPED');
    expect(taken.repository.fail).not.toHaveBeenCalled();
    expect([off, lost, taken].flatMap(({ sent }) => sent)).toEqual([]);
  });

  it('tries a failed call once more, adds up what both cost, and stores the last failure', async () => {
    const t = setup();
    const spent = new AiTokensSpentError('m', 5, 2, { cause: down() });
    t.provider.mockRejectedValue(spent);
    const first = await t.run().catch((error: unknown) => error as Error);

    expect(first).toBeInstanceOf(Error);
    expect(t.repository.putBack).toHaveBeenCalledWith(
      expect.anything(),
      {
        ...{ model: 'm', tokensIn: 5, tokensOut: 2 },
      },
      NOW,
    );
    expect(t.repository.fail).not.toHaveBeenCalled();

    Object.assign(t.row, { tokensIn: 5, tokensOut: 2 });
    await expect(t.run(1)).resolves.toBe('ERROR');
    expect(t.repository.fail).toHaveBeenCalledWith(
      expect.anything(),
      'ai.generation_failed',
      {
        ...{ model: 'm', tokensIn: 10, tokensOut: 4 },
      },
      NOW,
    );
    expect(JSON.stringify([String(first), t.logged, t.publishToPeople.mock.calls])).not.toContain(
      SECRET,
    );
  });

  it.each([
    [
      'the gate cannot be asked',
      (t: Setup) => t.gate.peek.mockRejectedValue(new ProviderGateUnavailableError()),
    ],
    [
      'the job cannot be put off',
      (t: Setup) => {
        t.gate.peek.mockResolvedValue({ allowed: false, reason: 'minute', retryInMs: 1_000 });
        t.moveToDelayed.mockRejectedValue(new Error('no redis'));
      },
    ],
    ['the claim fails', (t: Setup) => t.repository.claim.mockRejectedValue(new Error('no db'))],
  ])('stores the last failure when %s, and not the first', async (_why, breakIt) => {
    const t = setup();
    breakIt(t);
    await expect(t.run(0)).rejects.toThrow();
    expect(t.repository.fail).not.toHaveBeenCalled();
    await expect(t.run(1)).resolves.toBe('ERROR');
    expect(t.ended()).toEqual(['ai.generation_failed']);
  });

  it.each([
    ['an error of any kind', () => new Error(SECRET)],
    ['one that a call would be repeated for', down],
  ])('ends without a second call when a paid answer cannot be stored: %s', async (_kind, error) => {
    const t = setup();
    t.repository.store.mockRejectedValue(error());
    await expect(t.run()).resolves.toBe('ERROR');
    expect(t.repository.putBack).not.toHaveBeenCalled();
    expect(t.repository.fail).toHaveBeenCalledWith(
      expect.anything(),
      'ai.generation_failed',
      {
        ...{ model: 'm', tokensIn: 70, tokensOut: 30 },
      },
      NOW,
    );
    expect(JSON.stringify(t.logged)).not.toContain(SECRET);
  });

  it('stops after the longest time of a run, and stores no answer that comes later', async () => {
    const t = setup();
    t.provider.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => {
            resolve(good);
          }, AI_GENERATION_TIMEOUT_MS + 1),
        ),
    );
    const running = t.run();
    await vi.advanceTimersByTimeAsync(AI_GENERATION_TIMEOUT_MS + 1);
    await expect(running).resolves.toBe('ERROR');
    expect(t.ended()).toEqual(['ai.provider_timeout']);
    expect(t.repository.store).not.toHaveBeenCalled();
  });

  it('tells the channel that the summary is gone when an answer changed meanwhile', async () => {
    const t = setup();
    t.repository.store.mockResolvedValueOnce('changed');
    await expect(t.run()).resolves.toBe('NONE');
    expect(t.events()).toEqual(['NONE']);
    t.repository.store.mockResolvedValueOnce('lost');
    await expect(t.run()).resolves.toBe('SKIPPED');
    expect(t.events()).toEqual(['NONE']);
  });

  it('removes a start without answers', async () => {
    const t = setup();
    t.repository.listAnswers.mockResolvedValue([]);
    await expect(t.run()).resolves.toBe('NONE');
    expect(t.repository.drop).toHaveBeenCalledTimes(1);
    expect(t.sent).toEqual([]);
  });
});

describe('the reservation of a start in the daily limits (UL-1114)', () => {
  const settled = (tokens: number) => [`settle sum:token ${String(tokens)}`];
  const off = (t: Setup) => {
    t.settings.enabled = false;
  };
  const late = () => vi.setSystemTime(NOW.getTime() + STANDUP_SUMMARY_LAST_START_MS + 1);
  const closesInTheRun = (change: () => void) => (t: Setup) =>
    t.access.can.mockImplementation(() => {
      change();
      return Promise.resolve(true);
    });

  it.each<[string, string, number, (t: Setup) => unknown]>([
    ['the summary is ready', 'READY', 100, () => undefined],
    [
      'an answer changed meanwhile',
      'NONE',
      100,
      (t) => t.repository.store.mockResolvedValue('changed'),
    ],
    ['the row was taken', 'SKIPPED', 100, (t) => t.repository.store.mockResolvedValue('lost')],
    [
      'the paid answer cannot be stored',
      'ERROR',
      100,
      (t) => t.repository.store.mockRejectedValue(new Error('no db')),
    ],
    [
      'the paid answer names nobody',
      'ERROR',
      100,
      (t) =>
        t.provider.mockResolvedValue({
          ...good,
          data: { ...good.data, progress: [{ text: 'So', sources: [9] }] },
        }),
    ],
    ['the assistant went off', 'ERROR', 0, off],
    [
      'it went off right before the call',
      'ERROR',
      0,
      (t) => {
        closesInTheRun(() => {
          off(t);
        })(t);
      },
    ],
    ['the wait was too long', 'ERROR', 0, late],
    ['the right was lost', 'ERROR', 0, (t) => t.access.can.mockResolvedValue(false)],
    ['the answers are gone', 'NONE', 0, (t) => t.repository.listAnswers.mockResolvedValue([])],
    [
      'the row was taken before the call',
      'SKIPPED',
      0,
      (t) => t.repository.isRunning.mockResolvedValue(false),
    ],
    [
      'the thread is gone',
      'ERROR',
      0,
      (t) => {
        t.row.run.threadRoot = null as never;
      },
    ],
  ])('is replaced once with what was spent when %s', async (_why, result, tokens, change) => {
    const t = setup();
    change(t);
    await expect(t.run()).resolves.toBe(result);
    expect([...new Set(t.budget.calls)]).toEqual(settled(tokens));
  });

  it('adds what the earlier attempts cost, and is kept between them', async () => {
    const t = setup();
    t.provider.mockRejectedValue(new AiTokensSpentError('m', 5, 2, { cause: down() }));
    await expect(t.run()).rejects.toThrow('retrying');
    expect(t.budget.calls).toEqual([]);

    Object.assign(t.row, { tokensIn: 5, tokensOut: 2 });
    await expect(t.run(1)).resolves.toBe('ERROR');
    expect(t.budget.calls).toEqual(settled(14));
  });

  it('is kept while the job waits for the gate or the settings', async () => {
    const t = setup();
    t.gate.peek.mockResolvedValueOnce({ allowed: false, reason: 'minute', retryInMs: 1_000 });
    await expect(t.run()).rejects.toBeInstanceOf(DelayedError);
    t.provider.mockRejectedValueOnce(
      new ProviderGateBusyError({ reason: 'minute', retryInMs: 1_000 }),
    );
    await expect(t.run()).rejects.toBeInstanceOf(DelayedError);
    expect(t.budget.calls).toEqual([]);
  });

  it('is settled by the run whose row was taken before it went back to wait', async () => {
    const t = setup();
    t.provider.mockRejectedValue(new AiTokensSpentError('m', 5, 2, { cause: down() }));
    t.repository.putBack.mockResolvedValue(false);
    await expect(t.run()).resolves.toBe('SKIPPED');
    expect(t.budget.calls).toEqual(settled(7));
  });

  it('is settled by the run whose row was ended by somebody else before its failure', async () => {
    const t = setup();
    t.provider.mockRejectedValue(new AiTokensSpentError('m', 5, 2, { cause: down() }));
    t.repository.fail.mockResolvedValue(false);
    await expect(t.run(1)).resolves.toBe('SKIPPED');
    // Nobody else knows what the call has cost.
    expect(t.budget.calls).toEqual(settled(7));
  });

  it.each([
    ['an answer without usage', () => Promise.resolve({ ...good, tokensIn: 0, tokensOut: 0 }), 0],
    [
      'a call that ran out of time',
      () => Promise.reject(new APIConnectionTimeoutError({ message: 'late' })),
      1,
    ],
  ])('stays whole for %s', async (_what, answer, attemptsMade) => {
    const t = setup();
    t.provider.mockImplementation(answer);
    await t.run(attemptsMade);
    expect(t.budget.calls).toEqual(['keep sum:token', ...settled(0)]);

    // Redis did not take the note: the row counts a whole reservation itself.
    const lost = setup();
    lost.budget.keeps = false;
    lost.provider.mockImplementation(answer);
    await lost.run(attemptsMade);
    expect(lost.budget.calls).toEqual(['keep sum:token', ...settled(10_000)]);
  });

  it('is left to a run that had the start and may still live', async () => {
    const t = setup();
    t.row.startedAt = NOW;
    await expect(t.run()).resolves.toBe('ERROR');
    t.row.run.threadRoot = null as never;
    await expect(t.run()).resolves.toBe('ERROR');
    expect(t.budget.calls).toEqual([]);
  });

  it('is left to the run that claimed the start while this job looked at it', async () => {
    const t = setup();
    off(t);
    t.repository.fail.mockResolvedValue(false);
    await expect(t.run()).resolves.toBe('SKIPPED');
    t.settings.enabled = true;
    t.repository.claim.mockResolvedValue(false);
    await expect(t.run()).resolves.toBe('SKIPPED');
    expect(t.budget.calls).toEqual([]);
  });

  it('is left alone when the last claim fails and another run has the start', async () => {
    const t = setup();
    t.repository.claim.mockRejectedValue(new Error('no db'));
    t.repository.fail.mockResolvedValue(false);
    await expect(t.run(1)).resolves.toBe('SKIPPED');
    expect(t.budget.calls).toEqual([]);
  });

  it('is settled when the last claim fails and the start is ended here', async () => {
    const t = setup();
    t.repository.claim.mockRejectedValue(new Error('no db'));
    t.repository.putBack.mockRejectedValue(new Error('no db'));
    await expect(t.run(1)).resolves.toBe('ERROR');
    // The claim may have been stored, so the failure looks for it too.
    expect(t.repository.fail.mock.calls[0]).toMatchObject([{}, 'ai.generation_failed', {}, NOW]);
    expect(t.budget.calls).toEqual(settled(0));
  });

  it('is kept for the next attempt when the answer of the claim is lost', async () => {
    const t = setup();
    t.repository.claim.mockRejectedValueOnce(new Error('connection lost'));
    await expect(t.run()).rejects.toThrow('connection lost');
    expect(t.repository.putBack.mock.calls).toMatchObject([[data, { tokensIn: 0 }, NOW]]);
    expect(t.budget.calls).toEqual([]);
    await expect(t.run(1)).resolves.toBe('READY');
    expect(t.budget.calls).toEqual(settled(100));
  });

  it('is not touched by a job whose start was replaced', async () => {
    const t = setup();
    t.repository.find.mockResolvedValue({ ...t.row, runToken: 'other' });
    await expect(t.run()).resolves.toBe('SKIPPED');
    expect(t.budget.calls).toEqual([]);
  });

  it('is settled by the last attempt that cannot be put off after it went back', async () => {
    const t = setup();
    t.provider.mockRejectedValue(new ProviderGateBusyError({ reason: 'minute', retryInMs: 1_000 }));
    t.moveToDelayed.mockRejectedValue(new Error('no redis'));
    await expect(t.run(1)).resolves.toBe('ERROR');
    // The start is nobody's again, so the failure looks for it there.
    expect(t.repository.fail.mock.calls[0]).toMatchObject([{}, 'ai.generation_failed', {}, null]);
    expect(t.budget.calls).toEqual(settled(0));
  });

  it('comes back from the starts whose job was lost', async () => {
    const t = setup();
    t.repository.endOverdue.mockResolvedValueOnce([
      { runId: 'a', runToken: 'one', tokensIn: 0, tokensOut: 0 },
      { runId: 'b', runToken: 'two', tokensIn: 5, tokensOut: 2 },
    ]);
    await expect(t.sweep()).resolves.toBe('SWEPT');
    expect(t.repository.endOverdue).toHaveBeenCalledWith(
      new Date(NOW.getTime() - STANDUP_SUMMARY_MAX_WAIT_MS),
      undefined,
    );
    expect(t.budget.calls).toEqual(['settle sum:one 0', 'settle sum:two 7']);
    expect(t.repository.find).not.toHaveBeenCalled();
  });

  it('schedules the sweep at the start of the worker, and again later', () => {
    const t = setup();
    t.processor.onApplicationBootstrap();
    vi.advanceTimersByTime(10 * 60_000);
    t.processor.onModuleDestroy();
    vi.advanceTimersByTime(60 * 60_000);
    expect(t.upsertJobScheduler).toHaveBeenCalledTimes(2);
    expect(t.upsertJobScheduler).toHaveBeenCalledWith(
      'standup-summary-sweep',
      { every: 5 * 60_000 },
      { name: STANDUP_SUMMARY_SWEEP_JOB },
    );
  });
});

type Setup = ReturnType<typeof setup>;

describe('StandupSummarizeProcessor with an own provider of the workspace (UL-950)', () => {
  const aiSettings = { enabled: true, version: 'v1', rpmLimit: null, dailyTokenBudget: null };
  it('spends no attempt when the last look of the chain cannot read the switch', async () => {
    const t = setup();
    t.lastLook.mockRejectedValue(new AiSwitchUnknownError());

    await expect(t.run(1)).rejects.toBeInstanceOf(DelayedError);

    expect(t.sent).toEqual([]);
    expect(t.repository.putBack).toHaveBeenCalledTimes(1);
    expect(t.repository.fail).not.toHaveBeenCalled();
  });

  it('counts the start for who answers it, and ends it when that day is full', async () => {
    const t = setup();
    Object.assign(t.row, { tokensIn: 5, tokensOut: 2 });
    t.choose.mockImplementation(({ countIn }) => countIn({ dailyTokenBudget: 9 }));
    await expect(t.run()).resolves.toBe('READY');
    expect(t.budget.moved).toEqual([
      expect.objectContaining({
        ...{ id: 'sum:token', userId: 'ada', workspaceId: 'workspace', own: true },
        ...{ perWorkspacePerDay: 9, spent: 7 },
      }),
    ]);

    const until = { retryAfterMs: 1, resetAt: 1 };
    t.budget.moveDecision = { allowed: false, spent: 'WORKSPACE', limit: 'TOKENS', ...until };
    t.budget.calls.length = 0;
    await expect(t.run(0)).resolves.toBe('ERROR');
    expect(t.ended()).toEqual(['ai.workspace_token_budget_exhausted']);
    expect(t.budget.calls).toEqual(['settle sum:token 7']);
  });

  it('counts nothing for a start that is not its own any more', async () => {
    const t = setup();
    t.choose.mockImplementation(({ countIn }) => {
      t.repository.isRunning.mockResolvedValue(false);
      return countIn(null);
    });

    await expect(t.run()).resolves.toBe('SKIPPED');

    expect(t.budget.moved).toEqual([]);
    expect(t.budget.calls).toEqual(['settle sum:token 0']);
    expect(t.sent).toEqual([]);
  });

  it('sleeps when it finds no free slot for a provider chosen after it was let in', async () => {
    const t = setup();
    own(t, 'elsewhere');
    t.provider.mockImplementationOnce(() => new Promise(() => undefined));
    const other = t.run(1);
    await vi.advanceTimersByTimeAsync(0);
    t.repository.find.mockImplementation(() => Promise.resolve(t.row));
    t.choose.mockImplementation(({ countIn }) => countIn({ dailyTokenBudget: null }));
    expect(t.sent).toHaveLength(1);

    await expect(t.run(1)).rejects.toBeInstanceOf(DelayedError);

    expect(t.sent).toHaveLength(1);
    const wakesAt = t.moveToDelayed.mock.lastCall![0] - Date.now();
    expect(wakesAt).toBeGreaterThanOrEqual(OWN_SLOT_WAIT_MS);
    expect(wakesAt).toBeLessThan(OWN_SLOT_WAIT_MS + 1_000);
    expect(t.repository.putBack).toHaveBeenCalledTimes(1);
    expect(t.repository.fail).not.toHaveBeenCalled();
    expect(t.budget.moved).toEqual([]);

    await vi.advanceTimersByTimeAsync(AI_GENERATION_TIMEOUT_MS + AI_ABORT_GRACE_MS);
    await other;
    vi.setSystemTime(NOW);
    for (let run = 0; run < 2; run += 1) await expect(t.run(1)).resolves.toBe('READY');
  });

  it('wakes its job when the workspace has another provider once it sleeps', async () => {
    const t = setup();
    t.gate.peek.mockResolvedValue({ allowed: false, reason: 'day', retryInMs: 9e6 });
    await expect(t.run()).rejects.toBeInstanceOf(DelayedError);
    expect(t.promote).not.toHaveBeenCalled();

    t.repository.findOwnProvider.mockResolvedValue(aiSettings);
    await expect(t.run()).rejects.toBeInstanceOf(DelayedError);
    expect(t.promote).toHaveBeenCalledTimes(1);

    own(t);
    await expect(t.run()).rejects.toBeInstanceOf(DelayedError);
    expect(t.promote).toHaveBeenCalledTimes(1);
  });

  it.each(['fails', 'hangs'])('has its slot free again after a run that %s', async (how) => {
    const t = setup();
    own(t);
    t.provider.mockImplementationOnce(() =>
      how === 'fails' ? Promise.reject(down()) : new Promise(() => undefined),
    );
    const first = t.run(1);
    await vi.advanceTimersByTimeAsync(AI_GENERATION_TIMEOUT_MS + AI_ABORT_GRACE_MS);
    await expect(first).resolves.toBe('ERROR');

    vi.setSystemTime(NOW);
    await expect(t.run()).resolves.toBe('READY');
  });

  const own = (t: ReturnType<typeof setup>, workspaceId = 'workspace') => {
    const project = { workspaceId, workspace: { aiSettings } };
    const run = { ...t.row.run, config: { ...t.row.run.config, project } };
    t.repository.find.mockImplementation(() => Promise.resolve({ ...t.row, run }));
  };

  it('asks for the workspace, at its gate', async () => {
    const t = setup();
    own(t);

    await expect(t.run()).resolves.toBe('READY');

    expect(t.provider.mock.calls[0]![0].workspaceId).toBe('workspace');
    expect(t.gate.peek.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      'chat:ws:workspace:v1',
    ]);
  });

  it('keeps one slot of the worker free of own providers', async () => {
    const t = setup();
    own(t);
    let answer: (() => void) | undefined;
    t.provider.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => {
            resolve(good);
          };
        }),
    );
    const first = t.run();
    await vi.waitFor(() => {
      expect(answer).toBeDefined();
    });

    await expect(t.run()).rejects.toBeInstanceOf(DelayedError);

    expect(t.repository.claim).toHaveBeenCalledTimes(1);
    answer!();
    await expect(first).resolves.toBe('READY');
  });
});
