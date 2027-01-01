// UL-1114: what a press of "summarize" costs in the limits of AI questions, with the row, the counters
// and the rate limit in memory. The scripts run on a real Redis in standup-summary.int-spec.ts.
import { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { RateLimitBucket } from '../../core/rate-limit/rate-limit.store.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import type {
  AiBudgetDecision,
  AiBudgetLimits,
  AiBudgetReservation,
  AiRequestLimits,
} from '../ai/ai-token-budget.js';
import { AiTokenBudgetUnavailableError } from '../ai/ai-token-budget.js';
import { AiTokenBudgetStub } from '../ai/ai-token-budget.testing.js';
import type { ProviderGateDecision } from '../ai/provider-gate.js';
import {
  STANDUP_SUMMARY_LAST_START_MS,
  STANDUP_SUMMARY_MAX_WAIT_MS,
} from './standup-summary-job.js';
import type { StartSummaryResult, SummaryRun } from './standup-summary.repository.js';
import { StandupSummaryService } from './standup-summary.service.js';

const RESET_AT = Date.parse('2026-12-22T00:00:00Z');
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The counting of the script, in memory: an id holds its place until it is released. */
class CountingBudget extends AiTokenBudgetStub {
  readonly held = new Map<string, string>();

  constructor(private readonly heard: (command: string) => void) {
    super();
  }

  override async reserve(
    reservation: AiBudgetReservation,
    tokens: AiBudgetLimits,
    limits: AiRequestLimits,
  ): Promise<AiBudgetDecision> {
    this.heard('reserve');
    await tick();
    const decision = await super.reserve(reservation, tokens, limits);
    if (!decision.allowed) return decision;
    const own = [...this.held.values()].filter((user) => user === reservation.userId).length;
    const spent =
      own >= limits.perUserPerDay
        ? ('USER' as const)
        : this.held.size >= (limits.perWorkspacePerDay ?? Infinity)
          ? ('WORKSPACE' as const)
          : null;
    if (spent !== null) {
      return { allowed: false, spent, limit: 'REQUESTS', retryAfterMs: 1_000, resetAt: RESET_AT };
    }
    this.held.set(reservation.id, reservation.userId);
    return decision;
  }

  override release(id: string): Promise<void> {
    this.heard('release');
    this.held.delete(id);
    return super.release(id);
  }
}

interface Row extends SummaryRun {
  status: string;
  requestedAt: Date;
  startedAt: Date | null;
  tokensIn: number;
  tokensOut: number;
}

function setup(
  limits: Partial<Record<keyof AiRequestLimits, number>> = {},
  { perTenMinutes = 10, turns = true }: { perTenMinutes?: number; turns?: boolean } = {},
) {
  const state = {
    row: null as Row | null,
    /** How the transaction of a start ends. */
    store: (): Promise<unknown> => Promise.resolve(),
    refusal: null as 'hidden' | 'archived' | 'forbidden' | 'no_answers' | null,
    locked: false,
  };
  /** Every command to Redis says whether the channel row was locked. */
  const underLock: string[] = [];
  const redis = (name: string) => {
    if (state.locked) underLock.push(name);
  };
  const budget = new CountingBudget(redis);
  vi.spyOn(budget, 'reserve');
  vi.spyOn(budget, 'release');
  const hits = new Map<string, number>();
  const keyOf = ({ scope, subject }: RateLimitBucket) => `${scope}:${subject}`;
  const limiter = {
    consumeAttempt: vi.fn(async (buckets: RateLimitBucket[]) => {
      redis('limiter');
      await tick();
      const keys = buckets.map(keyOf);
      const full = buckets.some(
        (bucket) => (turns || bucket.limit !== 1) && (hits.get(keyOf(bucket)) ?? 0) >= bucket.limit,
      );
      if (full) return { allowed: false as const, retryAfterMs: 5_000 };
      for (const key of keys) hits.set(key, (hits.get(key) ?? 0) + 1);
      return { allowed: true as const, receipt: { keys, generations: keys } };
    }),
    release: vi.fn(({ keys }: { keys: string[] }) => {
      redis('limiter');
      for (const key of keys) hits.set(key, hits.get(key)! - 1);
      return Promise.resolve();
    }),
  };
  const gate = {
    peek: vi.fn((): Promise<ProviderGateDecision> => Promise.resolve({ allowed: true })),
  };
  let lock = Promise.resolve();
  const repository = {
    findOwnProvider: () => Promise.resolve(null),
    find: vi.fn(async () => {
      await tick();
      return state.row && { ...state.row, sections: null, sources: [], errorCode: null };
    }),
    answerVersions: () => Promise.resolve(new Map([['message', 1]])),
    endOverdue: vi.fn((before: Date) => {
      const { row } = state;
      if (row?.status !== 'PENDING' || row.startedAt !== null || row.requestedAt > before)
        return Promise.resolve([]);
      row.status = 'ERROR';
      return Promise.resolve([row]);
    }),
    /** One at a time, as under the lock of the channel row. */
    start: vi.fn((input: SummaryRun & { at: Date; aliveSince: Date }) => {
      const result = lock.then(async (): Promise<StartSummaryResult> => {
        state.locked = true;
        try {
          await tick();
          if (state.refusal !== null) return { status: state.refusal };
          const { row } = state;
          if (row?.status === 'PENDING' && row.requestedAt > input.aliveSince)
            return { status: 'pending', runToken: row.runToken };
          const { runId, runToken, at } = input;
          state.row = {
            ...{ runId, runToken, status: 'PENDING', requestedAt: at, startedAt: null },
            ...{ tokensIn: 0, tokensOut: 0 },
          };
          await state.store();
          return { status: 'started' };
        } finally {
          state.locked = false;
        }
      });
      lock = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    }),
  };
  const add = vi.fn(() => Promise.resolve());
  const service = new StandupSummaryService(
    {
      requireReadableProject: (_slug: string, _key: string, id: string) =>
        Promise.resolve({
          user: { id },
          scope: { workspaceId: 'workspace', projectId: 'project' },
        }),
    } as never,
    {
      findRun: () =>
        Promise.resolve({
          ...{ id: 'run', localDate: '2026-12-10' },
          threadRoot: { channelId: 'channel', channel: { archivedAt: null } },
        }),
    } as never,
    repository as never,
    {} as never,
    {
      can: () => Promise.resolve(true),
      canReadChannelFacts: () => true,
      canSendMessageFacts: () => true,
    } as never,
    { load: () => Promise.resolve(() => []) } as never,
    settingsStub({
      'ai.enabled': true,
      'ai.user_limits': { perUserPerDay: 50, perWorkspacePerDay: 500, ...limits },
      'rate_limits.ai_request': [{ limit: perTenMinutes, windowMs: 600_000 }],
    }),
    limiter as never,
    gate as never,
    budget,
    { publishToPeople: () => Promise.resolve() } as never,
    { add } as never,
  );
  /** The status and code of the answer. */
  const press = (userId = 'ada') =>
    service.generate('team', 'WEB', '2026-12-10', userId).then(
      ({ status }) => status,
      (error: unknown) => (error instanceof HttpException ? error.getResponse() : error),
    );
  const placesOfTenMinutes = (userId = 'ada') => hits.get(`ai:request:600000:${userId}`) ?? 0;
  const own = () => `sum:${state.row!.runToken}`;
  return {
    ...{ state, budget, limiter, gate, repository, add, press, placesOfTenMinutes, own, underLock },
  };
}

type Setup = ReturnType<typeof setup>;

describe('a press counts as a question of the panel (UL-1114)', () => {
  it('reserves under the token of its start, for who pressed and the workspace', async () => {
    const t = setup();
    await expect(t.press()).resolves.toBe('PENDING');

    expect(t.budget.reserved).toEqual([
      {
        ...{ id: t.own(), userId: 'ada', workspaceId: 'workspace', tokens: 10_000 },
        ...{ perUserPerDay: 300_000, perWorkspacePerDay: 3_000_000 },
      },
    ]);
    expect(t.budget.requestLimits).toEqual([{ perUserPerDay: 50, perWorkspacePerDay: 500 }]);
    expect(t.placesOfTenMinutes()).toBe(1);
    expect(t.budget.calls).toEqual([]);
  });

  it('costs nothing when it joins, and is not refused on a spent day', async () => {
    const t = setup({ perUserPerDay: 1 }, { perTenMinutes: 1 });
    await t.press();
    t.gate.peek.mockResolvedValue({ allowed: false, reason: 'day', retryInMs: 1_000 });

    await expect(Promise.all([t.press(), t.press('boris')])).resolves.toEqual([
      'PENDING',
      'PENDING',
    ]);

    expect(t.budget.reserve).toHaveBeenCalledTimes(1);
    expect([t.placesOfTenMinutes(), t.placesOfTenMinutes('boris')]).toEqual([1, 0]);
  });

  it.each<[string, Parameters<typeof setup>[0], number, [string, string]]>([
    ['the last place of a person in a day', { perUserPerDay: 1 }, 10, ['ada', 'ada']],
    ['the last place of the workspace', { perWorkspacePerDay: 1 }, 10, ['ada', 'boris']],
    ['the last place of ten minutes', {}, 1, ['ada', 'ada']],
  ])('two presses at once: one use, and both join at %s', async (_w, limits, rate, people) => {
    const t = setup(limits, { perTenMinutes: rate });

    await expect(Promise.all(people.map((who) => t.press(who)))).resolves.toEqual([
      'PENDING',
      'PENDING',
    ]);

    expect([...t.budget.held.keys()]).toEqual([t.own()]);
    expect(t.placesOfTenMinutes('ada') + t.placesOfTenMinutes('boris')).toBe(1);
    // Both add the job of the one start.
    expect(new Set(t.add.mock.calls.map((call: unknown[]) => JSON.stringify(call[1]))).size).toBe(
      1,
    );
  });

  it('two presses that do not wait for each other still pay for one', async () => {
    const t = setup({}, { turns: false });
    await expect(Promise.all([t.press(), t.press()])).resolves.toEqual(['PENDING', 'PENDING']);

    expect(t.budget.reserve).toHaveBeenCalledTimes(2);
    expect([...t.budget.held.keys()]).toEqual([t.own()]);
    expect(t.placesOfTenMinutes()).toBe(1);
  });

  it.each(['day', 'rate'] as const)(
    'joins a start that was stored while a limit refused it: %s',
    async (which) => {
      const t = setup({}, { perTenMinutes: which === 'rate' ? 0 : 10 });
      t.gate.peek.mockImplementation(() => {
        t.state.row = {
          ...{ runId: 'run', runToken: 'first', status: 'PENDING', requestedAt: new Date() },
          ...{ startedAt: null, tokensIn: 0, tokensOut: 0 },
        };
        return Promise.resolve(
          which === 'rate' ? { allowed: true } : { allowed: false, reason: 'day', retryInMs: 1 },
        );
      });
      await expect(t.press()).resolves.toBe('PENDING');
      expect(t.state.row!.runToken).toBe('first');
      expect(t.budget.held.size).toBe(0);
      expect(t.repository.start).not.toHaveBeenCalled();
    },
  );

  it('goes on without its turn when the press before it hangs', async () => {
    const t = setup();
    t.limiter.consumeAttempt.mockImplementation((buckets) =>
      Promise.resolve(
        buckets[0]!.scope === 'standup:summary:start'
          ? { allowed: false, retryAfterMs: 5_000 }
          : { allowed: true, receipt: { keys: [], generations: [] } },
      ),
    );
    await expect(t.press()).resolves.toBe('PENDING');
    expect(t.repository.start).toHaveBeenCalledTimes(1);
  }, 10_000);

  it('asks Redis nothing while the channel row is locked', async () => {
    const t = setup();
    await t.press();
    t.state.row!.status = 'READY';
    t.state.refusal = 'archived';
    await t.press();
    expect(t.repository.start).toHaveBeenCalledTimes(2);
    expect(t.underLock).toEqual([]);
  });
});

describe('a press that is refused (UL-1114)', () => {
  const day = (retryInMs = 9e6): ProviderGateDecision => ({
    ...{ allowed: false, reason: 'day', retryInMs, resetAt: RESET_AT },
  });
  const spent = (who: 'USER' | 'WORKSPACE', limit: 'REQUESTS' | 'TOKENS'): AiBudgetDecision => ({
    ...{ allowed: false, spent: who, limit, retryAfterMs: 1_000, resetAt: RESET_AT },
  });
  const nothingIsLeft = (t: Setup) => {
    expect(t.budget.held.size).toBe(0);
    expect(t.placesOfTenMinutes()).toBe(0);
    expect(t.add).not.toHaveBeenCalled();
  };

  it.each([
    ['ai.daily_requests_exhausted', spent('USER', 'REQUESTS')],
    ['ai.token_budget_exhausted', spent('USER', 'TOKENS')],
    ['ai.workspace_daily_requests_exhausted', spent('WORKSPACE', 'REQUESTS')],
    ['ai.workspace_token_budget_exhausted', spent('WORKSPACE', 'TOKENS')],
  ])('answers 429 %s with the time of the reset', async (code, decision) => {
    const t = setup();
    t.budget.decision = decision;
    await expect(t.press()).resolves.toMatchObject({
      ...{ statusCode: 429, code, retryAfterMs: 1_000, resetAt: '2026-12-22T00:00:00.000Z' },
    });
    expect(t.state.row).toBeNull();
    nothingIsLeft(t);
  });

  it('answers 429 at once when the day of the provider is spent, before the own limits', async () => {
    const t = setup({ perUserPerDay: 0 }, { perTenMinutes: 0 });
    for (const closed of [
      day(),
      { ...day(STANDUP_SUMMARY_LAST_START_MS + 1), reason: 'cooldown' } as ProviderGateDecision,
    ]) {
      t.gate.peek.mockResolvedValue(closed);
      await expect(t.press()).resolves.toMatchObject({
        ...{ statusCode: 429, code: 'ai.quota_exhausted', resetAt: '2026-12-22T00:00:00.000Z' },
      });
    }
    // With the share of background work, as the worker will ask.
    expect(t.gate.peek).toHaveBeenCalledWith(expect.anything(), 10, { limits: undefined });
    expect(t.budget.reserve).not.toHaveBeenCalled();
    nothingIsLeft(t);
  });

  it('waits out a short pause in the queue, and starts when the gate cannot be asked', async () => {
    const t = setup();
    t.gate.peek.mockResolvedValueOnce({
      ...{ allowed: false, reason: 'cooldown', retryInMs: STANDUP_SUMMARY_LAST_START_MS },
    });
    await expect(t.press()).resolves.toBe('PENDING');
    t.state.row!.status = 'READY';
    t.gate.peek.mockRejectedValueOnce(new Error('down'));
    await expect(t.press()).resolves.toBe('PENDING');
  });

  it('gives the day back when the limit of ten minutes refuses', async () => {
    const t = setup({}, { perTenMinutes: 0 });
    await expect(t.press()).resolves.toMatchObject({
      ...{ statusCode: 429, code: 'request.rate_limited' },
    });
    nothingIsLeft(t);
  });

  it.each(['hidden', 'archived', 'forbidden', 'no_answers'] as const)(
    'costs nothing when the checks under the lock refuse it: %s',
    async (refusal) => {
      const t = setup();
      t.state.refusal = refusal;
      await t.press();
      expect(t.repository.start).toHaveBeenCalledTimes(1);
      nothingIsLeft(t);
      // And its turn is over: the next press need not wait for it.
      const turn = ['standup:summary:start:run'];
      expect(t.limiter.release).toHaveBeenCalledWith({ keys: turn, generations: turn });
      t.state.refusal = null;
      await expect(t.press()).resolves.toBe('PENDING');
      expect(t.repository.start).toHaveBeenCalledTimes(2);
    },
  );

  it('answers 503 without the counters, and takes back what they may have counted', async () => {
    const t = setup();
    t.budget.decision = new AiTokenBudgetUnavailableError();
    await expect(t.press()).resolves.toMatchObject({ code: 'service.unavailable' });
    expect(t.budget.release).toHaveBeenCalledTimes(1);
    expect(t.state.row).toBeNull();
    nothingIsLeft(t);
  });
});

describe('a start whose end nobody saw (UL-1114)', () => {
  it('stays counted when the row was stored and only the answer was lost', async () => {
    const t = setup();
    t.state.store = () => Promise.reject(new Error('connection lost'));
    await t.press();
    expect([...t.budget.held.keys()]).toEqual([t.own()]);
    expect(t.placesOfTenMinutes()).toBe(1);
  });

  it('is uncounted when nothing was stored', async () => {
    const t = setup();
    t.state.store = () => {
      t.state.row = null;
      return Promise.reject(new Error('rolled back'));
    };
    await t.press();
    expect(t.budget.held.size).toBe(0);
    expect(t.placesOfTenMinutes()).toBe(0);
  });

  it('stays counted when nobody can say', async () => {
    const t = setup();
    t.state.store = () => {
      t.repository.find.mockRejectedValue(new Error('no db'));
      return Promise.reject(new Error('no db'));
    };
    await t.press();
    expect(t.budget.held.size).toBe(1);
  });

  const overdue = (startedAt: Date | null): Row => ({
    ...{ runId: 'run', runToken: 'old', status: 'PENDING', startedAt, tokensIn: 5, tokensOut: 2 },
    requestedAt: new Date(Date.now() - STANDUP_SUMMARY_MAX_WAIT_MS - 1),
  });

  it('gives back what a lost start held before the new one is counted', async () => {
    const t = setup();
    t.state.row = overdue(null);
    vi.mocked(t.budget.reserve).mockImplementation(() => {
      expect(t.budget.calls).toEqual(['settle sum:old 7']);
      return Promise.resolve({ allowed: true });
    });
    await expect(t.press()).resolves.toBe('PENDING');
    expect(t.state.row.runToken).not.toBe('old');
    expect(t.budget.calls).toEqual(['settle sum:old 7']);
  });

  it('leaves the reservation of one that a run had claimed', async () => {
    const t = setup();
    t.state.row = overdue(new Date());
    await expect(t.press()).resolves.toBe('PENDING');
    expect(t.state.row.runToken).not.toBe('old');
    expect(t.budget.calls).toEqual([]);
  });
});
