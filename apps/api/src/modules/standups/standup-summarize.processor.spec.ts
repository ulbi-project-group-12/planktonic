// What the worker does around the one model call of a summary (UL-407): waits, failures, stops. The
// rows, the answers and the rights are tested on a real database in standup-summary.int-spec.ts.
import { DelayedError, type Job } from 'bullmq';
import { InternalServerError } from 'openai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_GENERATION_TIMEOUT_MS } from '../ai/ai-priority.js';
import type { AiChainRequest } from '../ai/ai-model-chain.js';
import { AiTokensSpentError } from '../ai/ai-failure.js';
import { ProviderGateBusyError, ProviderGateUnavailableError } from '../ai/provider-gate.js';
import { StandupSummarizeProcessor } from './standup-summarize.processor.js';
import { STANDUP_SUMMARY_LAST_START_MS, type StandupSummaryJob } from './standup-summary-job.js';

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
      config: { projectId: 'project', project: { workspaceId: 'workspace' } },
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
    store: vi.fn(() => Promise.resolve('stored' as 'stored' | 'changed' | 'lost')),
  };
  const access = { can: vi.fn(() => Promise.resolve(true)) };
  const sent: string[] = [];
  /** What the provider does with a request that was let through. */
  const provider = vi.fn<(request: AiChainRequest<unknown>) => Promise<unknown>>(() =>
    Promise.resolve(good),
  );
  const chain = {
    chat: vi.fn(async (request: AiChainRequest<unknown>) => {
      await request.beforeSend();
      const { messages } = request;
      sent.push(JSON.stringify(typeof messages === 'function' ? messages() : messages));
      return provider(request);
    }),
  };
  const gate = { peek: vi.fn(() => Promise.resolve<object>({ allowed: true })) };
  const settings = { enabled: true, fresh: true };
  const publishToPeople = vi.fn(() => Promise.resolve());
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
    { publishToPeople } as never,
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
      } as unknown as Job<StandupSummaryJob>,
      'lock',
    );
  const ended = () => repository.fail.mock.calls.map((call: unknown[]) => call[1]);
  const events = () =>
    publishToPeople.mock.calls.map((call: unknown[]) => (call[2] as { status: string }).status);
  return {
    ...{ row, repository, access, provider, sent, gate, settings, publishToPeople },
    ...{ logged, moveToDelayed, run, ended, events },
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

  it('wakes no later than its start may begin, and then ends', async () => {
    const t = setup();
    t.gate.peek.mockResolvedValue({ allowed: false, reason: 'day', retryInMs: 9e6 });
    await expect(t.run()).rejects.toBeInstanceOf(DelayedError);
    const until = t.moveToDelayed.mock.calls[0]![0];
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
    expect(t.repository.putBack).toHaveBeenCalledWith(expect.anything(), {
      ...{ model: 'm', tokensIn: 5, tokensOut: 2 },
    });
    expect(t.repository.fail).not.toHaveBeenCalled();

    Object.assign(t.row, { tokensIn: 5, tokensOut: 2 });
    await expect(t.run(1)).resolves.toBe('ERROR');
    expect(t.repository.fail).toHaveBeenCalledWith(expect.anything(), 'ai.generation_failed', {
      ...{ model: 'm', tokensIn: 10, tokensOut: 4 },
    });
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
    expect(t.repository.fail).toHaveBeenCalledWith(expect.anything(), 'ai.generation_failed', {
      ...{ model: 'm', tokensIn: 70, tokensOut: 30 },
    });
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

type Setup = ReturnType<typeof setup>;
