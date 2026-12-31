import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MESSAGE_NEW_EVENT } from '@app/contracts';
import { ApiError, createQueryClient, getChannelGetByIdQueryKey, getSocket } from '@/shared/api';
import { applyChannelRemoved } from './access-events';
import { leaveChannel } from './leave-channel';

const api = vi.hoisted(() => ({
  request: undefined as ((kind: 'leave' | 'read') => Promise<unknown>) | undefined,
}));
vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/shared/api')>()),
  channelLeave: () => api.request?.('leave'),
  channelGetById: () => api.request?.('read'),
}));

const CHANNEL = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e71';
const notFound = () =>
  new ApiError(404, { statusCode: 404, code: 'channel.not_found', message: '' });

/** A repeatable source of chance (mulberry32). */
const chance = (seed: number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

interface Request {
  kind: 'leave' | 'read';
  /** What the server said and when; undefined until it has the request. */
  said?: { at: number; isIn: boolean };
  resolve: () => void;
  reject: (error: Error) => void;
}

/** One leave against a server where others remove the person and add them back meanwhile. */
async function run(seed: number, isCalm: boolean) {
  const random = chance(seed);
  const queryClient = createQueryClient({ retry: false });
  let now = 0;
  let isMember = true;
  let request: Request | undefined;
  let requests = 0;
  /** The latest moment at which the server had the person in the channel, as far as is known here. */
  let knownIn = 0;
  let decidedBy: { at: number; isIn: boolean } | undefined;
  let outcome: 'left' | 'failed' | undefined;
  let lost = false;
  // One connection: what is sent first comes first.
  const events: { kind: 'live' | 'removed'; at: number }[] = [];
  const reads: { at: number }[] = [];

  api.request = (kind) => {
    requests += 1;
    return new Promise<void>((resolve, reject) => {
      request = { kind, resolve, reject };
    });
  };
  const serverTakes = () => {
    if (!request || request.said) return;
    if (request.kind === 'leave') {
      request.said = { at: now, isIn: false };
      // As the api: whoever is out already gets "not found", and no event.
      if (isMember) events.push({ kind: 'removed', at: now });
      else request.resolve = request.reject.bind(undefined, notFound());
      isMember = false;
    } else {
      request.said = { at: now, isIn: isMember };
      if (!isMember) request.resolve = request.reject.bind(undefined, notFound());
    }
  };
  const answer = (isLost: boolean) => {
    if (!request) return;
    const { said, resolve, reject } = request;
    if (isLost) {
      lost = true;
      request = undefined;
      reject(new ApiError(503, undefined));
    } else if (said) {
      request = undefined;
      decidedBy = said;
      resolve();
    }
  };
  const others = [
    () => {
      if (isMember) events.push({ kind: 'removed', at: now });
      isMember = false;
    },
    () => {
      isMember = true;
    },
    () => {
      answer(true);
    },
  ];
  const ordinary = [
    serverTakes,
    serverTakes,
    () => {
      answer(false);
    },
    () => {
      if (isMember) events.push({ kind: 'live', at: now });
    },
    () => {
      if (isMember) reads.push({ at: now });
    },
    async () => {
      const read = reads.shift();
      if (!read) return;
      knownIn = Math.max(knownIn, read.at);
      await queryClient.query({
        queryKey: getChannelGetByIdQueryKey('acme', CHANNEL),
        queryFn: () => ({ id: CHANNEL }),
      });
    },
    () => {
      const event = events.shift();
      if (event?.kind === 'live') {
        knownIn = Math.max(knownIn, event.at);
        for (const listener of getSocket().listeners(MESSAGE_NEW_EVENT)) {
          (listener as (payload: unknown) => void)({ message: { channelId: CHANNEL } });
        }
      } else if (event) void applyChannelRemoved(queryClient, { channelIds: [CHANNEL] });
    },
  ];
  const steps: (() => unknown)[] = isCalm ? ordinary : [...ordinary, ...others];

  leaveChannel(queryClient, 'acme', CHANNEL, () => {
    // The point of it all: nothing known here is newer than the answer that decided.
    expect(decidedBy?.isIn, `seed ${String(seed)}: the server said "in"`).toBe(false);
    expect(knownIn, `seed ${String(seed)}: seen in the channel later`).toBeLessThan(
      decidedBy?.at ?? 0,
    );
    outcome = 'left';
  }).then(
    () => {
      expect(outcome).toBe('left');
    },
    (error: unknown) => {
      if (outcome === 'left' || (error as Error).name === 'AssertionError') throw error;
      outcome = 'failed';
    },
  );
  for (let step = 0; outcome === undefined && step < 400; step += 1) {
    now += 1;
    await steps[Math.floor(random() * steps.length)]?.();
    await settle();
  }
  queryClient.clear();
  return { outcome, requests, lost };
}

describe('a leave in any order of answers and events (UL-1021)', () => {
  const failures: unknown[] = [];
  const onRejection = (reason: unknown) => failures.push(reason);
  beforeEach(() => {
    process.on('unhandledRejection', onRejection);
  });
  afterEach(() => {
    process.off('unhandledRejection', onRejection);
    api.request = undefined;
  });

  it('counts as left only by an answer newer than every sign of membership', async () => {
    const seen = { left: 0, failed: 0, asked: 0 };
    for (let seed = 1; seed <= 400; seed += 1) {
      const { outcome, requests } = await run(seed, false);
      expect(outcome, `seed ${String(seed)}`).toBeDefined();
      expect(requests).toBeLessThanOrEqual(3);
      if (outcome) seen[outcome] += 1;
      if (requests > 1) seen.asked += 1;
    }
    expect(failures).toEqual([]);
    // The runs do reach each outcome.
    expect(Math.min(seen.left, seen.failed, seen.asked)).toBeGreaterThan(20);
  }, 60_000);

  it('nearly always succeeds in a busy channel when nobody else touches the membership', async () => {
    let left = 0;
    for (let seed = 1; seed <= 200; seed += 1) {
      const { outcome, requests } = await run(seed, true);
      expect(requests).toBeLessThanOrEqual(3);
      if (outcome === 'left') left += 1;
    }
    expect(failures).toEqual([]);
    expect(left).toBeGreaterThan(180);
  }, 60_000);
});
