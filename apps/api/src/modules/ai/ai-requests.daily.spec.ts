// UL-1074: whatever happens to a send, the day counts the requests that have a row. Random orders of
// sends, twins, faults and cancels against the real service, with the counters in memory; the script
// itself runs on a real Redis in test/integration/ai-token-budget.int-spec.ts.
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CreateAiRequestSchema } from '@app/contracts';
import type { RateLimiter } from '../../core/rate-limit/rate-limiter.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import type { AiCancelBus } from './ai-cancel.bus.js';
import type { AiCitationAccess } from './ai-citation-access.js';
import type { AiGateWaiters } from './ai-gate-waiters.js';
import type { AiGenerateJob } from './ai-priority.js';
import type { AiRequestRow, AiRequestsRepository, NewAiRequest } from './ai-requests.repository.js';
import { AiRequestsService } from './ai-requests.service.js';
import type { AiScopeAccess } from './ai-scope-access.js';
import type { AiBudgetDecision, AiBudgetReservation, AiRequestLimits } from './ai-token-budget.js';
import { AiTokenBudgetStub } from './ai-token-budget.testing.js';
import { noModelRests } from './ai-model-rest.testing.js';
import type { ProviderGate } from './provider-gate.js';

const LIMITS = { perUserPerDay: 5, perWorkspacePerDay: 8 } satisfies AiRequestLimits;

/** The counting of the script, in memory: a request is in `held` from its reserve to its release. */
class CountingBudget extends AiTokenBudgetStub {
  readonly held = new Map<string, string>();

  override reserve(
    { id, userId }: AiBudgetReservation,
    _tokens: unknown,
    limits: AiRequestLimits,
  ): Promise<AiBudgetDecision> {
    const own = [...this.held.values()].filter((user) => user === userId).length;
    const refuse = (spent: 'USER' | 'WORKSPACE') =>
      Promise.resolve({
        allowed: false as const,
        spent,
        limit: 'REQUESTS' as const,
        retryAfterMs: 1,
        resetAt: 1,
      });
    if (own + 1 > limits.perUserPerDay) return refuse('USER');
    if (this.held.size + 1 > (limits.perWorkspacePerDay ?? Infinity)) return refuse('WORKSPACE');
    this.held.set(id, userId);
    return Promise.resolve({ allowed: true });
  }

  override release(id: string): Promise<void> {
    this.held.delete(id);
    return Promise.resolve();
  }
}

/** A repeatable generator (mulberry32), so that a failing order can be run again by its seed. */
function randomOf(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

type Fault = 'none' | 'limiter' | 'insert' | 'answer-lost' | 'nobody-can-say' | 'queue' | 'switch';
const FAULTS: Fault[] = [
  'none',
  'none',
  'none',
  'limiter',
  'insert',
  'answer-lost',
  'nobody-can-say',
  'queue',
  'switch',
];

/** One stand: rows by `user/clientRequestId`, two services (replicas) over the same state. */
function stand(random: (below: number) => number) {
  const budget = new CountingBudget();
  const rows = new Map<string, AiRequestRow>();
  /** Requests without a row that stay counted, since nobody could say whether they have one. */
  const unknown = new Set<string>();
  const pause = async () => {
    for (let turns = random(4); turns > 0; turns -= 1) await Promise.resolve();
  };
  const byId = (id: string) => [...rows.values()].find((row) => row.id === id) ?? null;

  const replica = (fault: Fault) => {
    const repository = {
      findByClientRequestId: async (userId: string, key: string) => {
        await pause();
        return rows.get(`${userId}/${key}`) ?? null;
      },
      insertOrFind: async (input: NewAiRequest & { id: string }) => {
        await pause();
        if (fault === 'insert') throw new Error('not stored');
        if (fault === 'nobody-can-say') {
          unknown.add(input.id);
          throw new Error('not stored, and the read fails as well');
        }
        const key = `${input.userId}/${input.clientRequestId}`;
        const twin = rows.get(key);
        if (twin) return { row: twin, created: false };
        const row = {
          ...input,
          status: 'QUEUED',
          result: null,
          errorCode: null,
          createdAt: new Date(0),
          finishedAt: null,
        } as unknown as AiRequestRow;
        rows.set(key, row);
        if (fault === 'answer-lost') throw new Error('stored, but the read after it failed');
        return { row, created: true };
      },
      findSpent: (id: string) => {
        if (fault === 'nobody-can-say') return Promise.reject(new Error('away'));
        const row = byId(id);
        return Promise.resolve(row && { status: row.status, tokensIn: 0, tokensOut: 0 });
      },
      cancel: (id: string) => {
        const row = byId(id);
        if (row?.status !== 'QUEUED') return Promise.resolve(null);
        row.status = 'CANCELLED';
        return Promise.resolve('QUEUED');
      },
      findOwn: (id: string) => Promise.resolve(byId(id)),
      findOwnProvider: () => Promise.resolve(null),
      findLastReadSeq: () => Promise.resolve(0n),
    };
    const base = settingsStub({
      'ai.user_limits': LIMITS,
      'ai.enabled': fault !== 'switch',
    });
    return new AiRequestsService(
      repository as unknown as AiRequestsRepository,
      {
        resolve: () =>
          Promise.resolve({
            ...{ workspaceId: 'w', projectId: 'p', rootMessageId: null },
            ...{ channelId: 'c', channelType: 'PUBLIC' },
          }),
      } as unknown as AiScopeAccess,
      { publish: () => undefined } as unknown as RealtimePublisher,
      { publish: () => Promise.resolve() } as unknown as AiCancelBus,
      {
        consume: async () => {
          await pause();
          return fault === 'limiter' ? { allowed: false, retryAfterMs: 1 } : { allowed: true };
        },
      } as unknown as RateLimiter,
      base,
      {
        add: () => (fault === 'queue' ? Promise.reject(new Error('away')) : Promise.resolve()),
        getJob: () => Promise.resolve(undefined),
        remove: () => Promise.resolve(1),
      } as unknown as Queue<AiGenerateJob>,
      { peek: () => Promise.resolve({ allowed: true }) } as unknown as ProviderGate,
      {} as AiCitationAccess,
      budget,
      { lineShortened: () => undefined } as unknown as AiGateWaiters,
      noModelRests,
    );
  };
  return { budget, rows, unknown, replica };
}

function body(clientRequestId: string) {
  return CreateAiRequestSchema.parse({
    kind: 'CATCHUP',
    scope: {
      type: 'CHANNEL',
      workspaceSlug: 'acme',
      channelId: '00000000-0000-7000-8000-000000000001',
    },
    clientRequestId,
  });
}

beforeEach(() => {
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

it('counts exactly the stored requests, in any order of sends, twins, faults and cancels', async () => {
  const seen = { stored: 0, refused: 0, cancelled: 0, twins: 0 };
  for (let seed = 1; seed <= 300; seed += 1) {
    const random = randomOf(seed);
    const { budget, rows, unknown, replica } = stand(random);
    const users = ['ann', 'bob'];
    const keys = users.map(() => Array.from({ length: 9 }, () => randomUUID()));

    for (let step = 0; step < 12; step += 1) {
      // Up to three things at once, on replicas of their own.
      await Promise.all(
        Array.from({ length: 1 + random(3) }, async () => {
          const who = random(users.length);
          const user = users[who]!;
          const own = [...rows.values()].filter((row) => row.userId === user);
          if (own.length > 0 && random(4) === 0) {
            const { id } = own[random(own.length)]!;
            await replica('none')
              .cancelRequest(id, user)
              .then(
                () => (seen.cancelled += 1),
                () => undefined,
              );
            return;
          }
          const key = keys[who]![random(9)]!;
          if (rows.has(`${user}/${key}`)) seen.twins += 1;
          const send = replica(FAULTS[random(FAULTS.length)]!).createRequest(body(key), user);
          await send.then(
            () => (seen.stored += 1),
            () => (seen.refused += 1),
          );
        }),
      );

      const counted = [...budget.held.keys()].sort();
      const stored = [...rows.values()].map(({ id }) => id);
      expect(counted, `seed ${String(seed)}`).toEqual([...stored, ...unknown].sort());
      for (const user of users) {
        const own = [...rows.values()].filter((row) => row.userId === user);
        expect(own.length).toBeLessThanOrEqual(LIMITS.perUserPerDay);
      }
      expect(rows.size).toBeLessThanOrEqual(LIMITS.perWorkspacePerDay);
    }
  }
  // The orders did reach every kind of event.
  for (const count of Object.values(seen)) expect(count).toBeGreaterThan(50);
});
