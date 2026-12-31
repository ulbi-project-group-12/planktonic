import type { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHANNEL_REMOVED_EVENT, SERVER_TO_CLIENT_EVENT_SCHEMAS } from '@app/contracts';
import { z } from 'zod';
import { ApiError, createQueryClient, getChannelGetByIdQueryKey, getSocket } from '@/shared/api';
import { applyChannelRemoved } from './access-events';
import { leaveChannel, SIGN_EVENTS } from './leave-channel';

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

interface JsonSchema {
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  type?: string;
  const?: unknown;
  enum?: unknown[];
  pattern?: string;
  maxLength?: number;
  format?: string;
  minimum?: number;
  required?: string[];
}

/** Where an event names a channel: the way to every field called like that, the shortest first. */
function channelPaths(schema: JsonSchema): string[][] {
  const ways = Object.entries(schema.properties ?? {}).flatMap(([name, field]) =>
    /^channelIds?$/.test(name) ? [[name]] : channelPaths(field).map((path) => [name, ...path]),
  );
  const parts = [schema.items, ...(schema.anyOf ?? []), ...(schema.oneOf ?? [])];
  return [...ways, ...parts.flatMap((part) => (part ? channelPaths(part) : []))].sort(
    (a, b) => a.length - b.length,
  );
}

const STRINGS = [CHANNEL, '👍', '2026-12-31T10:00:00.000Z', '1', 'web', 'WEB', 'WEB-1', 'a0'];

/** A payload that fits the schema, with every id being that of the channel. */
function sampleOf(schema: JsonSchema): unknown {
  if ('const' in schema) return schema.const;
  if (schema.enum) return schema.enum[0];
  const [either] = schema.anyOf ?? schema.oneOf ?? [];
  if (either) return sampleOf(either);
  if (schema.type === 'object') {
    return Object.fromEntries(
      Object.entries(schema.properties ?? {})
        .filter(([name]) => schema.required?.includes(name))
        .map(([name, field]) => [name, sampleOf(field)]),
    );
  }
  if (schema.type === 'array') return schema.items ? [sampleOf(schema.items)] : [];
  if (schema.type === 'integer' || schema.type === 'number')
    return Math.max(schema.minimum ?? 0, 1);
  if (schema.type === 'boolean') return false;
  if (schema.type === 'null') return null;
  const { pattern = '', maxLength = Infinity } = schema;
  return STRINGS.find((text) => text.length <= maxLength && new RegExp(pattern).test(text));
}

/** Every event of the contract that names a channel. */
const namingEvents = Object.entries(SERVER_TO_CLIENT_EVENT_SCHEMAS).flatMap(([event, schema]) => {
  const json = z.toJSONSchema(schema, { unrepresentable: 'any' }) as JsonSchema;
  return channelPaths(json).length > 0 ? [{ event, schema, payload: sampleOf(json) }] : [];
});
const signs = namingEvents.filter(({ event }) => event !== CHANNEL_REMOVED_EVENT);

/** The event comes over the socket, naming the channel unless told otherwise. */
function emit({ event, payload }: { event: string; payload: unknown }): void {
  for (const listener of getSocket().listeners(event as (typeof SIGN_EVENTS)[number])) {
    (listener as (payload: unknown) => void)(payload);
  }
}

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
        const sign = signs[Math.floor(random() * signs.length)];
        if (sign) emit(sign);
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

describe('a sign of membership during a leave (UL-1021)', () => {
  afterEach(() => {
    api.request = undefined;
  });

  /** What a leave asks for when `during` happens before its 204; the channel answers "not found". */
  async function requestsWith(during: (queryClient: QueryClient) => unknown) {
    const queryClient = createQueryClient({ retry: false });
    const asked: string[] = [];
    api.request = async (kind) => {
      asked.push(kind);
      if (kind === 'read') throw notFound();
      await during(queryClient);
    };
    const onOut = vi.fn();
    await leaveChannel(queryClient, 'acme', CHANNEL, onOut);
    expect(onOut).toHaveBeenCalledOnce();
    // Nothing goes on listening.
    expect(queryClient.getQueryCache().hasListeners()).toBe(false);
    expect(SIGN_EVENTS.filter((event) => getSocket().listeners(event).length > 0)).toEqual([]);
    return asked;
  }

  // A new event that names a channel fails here until it is a sign, or is left out with a reason:
  // `channel:removed` says the opposite.
  it('is every event of the contract that names a channel, but for the removal', () => {
    expect(signs.map(({ event }) => event).sort()).toEqual([...SIGN_EVENTS].sort());
  });

  it.each(signs)('$event after a removal: the channel is asked for', async (sign) => {
    expect(sign.schema.safeParse(sign.payload).error).toBeUndefined();
    const asked = await requestsWith((queryClient) => {
      void applyChannelRemoved(queryClient, { channelIds: [CHANNEL] });
      emit(sign);
    });
    expect(asked).toEqual(['leave', 'read']);
  });

  it.each(signs)('$event that names no channel is ignored without an error', async ({ event }) => {
    const asked = await requestsWith(() => {
      for (const holder of [null, undefined, 7, 'text', [], {}, { channelId: 7 }]) {
        emit({ event, payload: holder });
        emit({ event, payload: { message: holder, reply: holder, pin: holder } });
        emit({ event, payload: { notification: holder } });
        emit({ event, payload: { notification: { message: holder } } });
      }
    });
    expect(asked).toEqual(['leave']);
  });

  // A newer server may send values that the schemas here refuse.
  it.each(signs)('$event with other fields unknown here is a sign', async (sign) => {
    /** The same names of the channel, and every other value replaced. */
    const strange = (value: unknown, name = ''): unknown => {
      if (name === 'channelId') return value;
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return { new: 1 };
      return Object.fromEntries(
        Object.entries(value).map(([key, field]) => [key, strange(field, key)]),
      );
    };
    const payload = strange({ ...(sign.payload as object), fresh: 1 });
    expect(
      await requestsWith(() => {
        emit({ event: sign.event, payload });
      }),
    ).toEqual(['leave', 'read']);
  });

  const ids = { messageId: CHANNEL, authorId: CHANNEL, channelId: CHANNEL };
  const message = {
    id: CHANNEL,
    seq: '1',
    channelId: CHANNEL,
    authorId: CHANNEL,
    clientMsgId: CHANNEL,
    body: 'hi',
    createdAt: '2026-12-31T10:00:00.000Z',
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  };
  it.each<[string, string, unknown]>([
    ['a field more, at two depths', 'message:new', { message: { ...message, fresh: 1 }, fresh: 1 }],
    ['a new kind of mention', 'mention:new', { ...ids, seq: '1', kind: 'TEAM' }],
    [
      'a new status of a file',
      'message:new',
      { message: { ...message, attachments: [{ id: CHANNEL, status: 'SCANNING' }] } },
    ],
    [
      'a new status of a task',
      'task:created',
      { ...ids, workspaceSlug: 'acme', version: 1, task: { key: 'WEB-1', status: 'BLOCKED' } },
    ],
  ])('%s of a newer server (%s): the channel is asked for', async (_, event, payload) => {
    const asked = await requestsWith((queryClient) => {
      void applyChannelRemoved(queryClient, { channelIds: [CHANNEL] });
      emit({ event, payload });
    });
    expect(asked).toEqual(['leave', 'read']);
  });

  const read = (queryKey: string[], data: unknown) => (queryClient: QueryClient) =>
    queryClient.query({ queryKey, queryFn: () => data });

  it.each([
    ['a thread', read(['thread', CHANNEL.toUpperCase(), 'root'], {})],
    ['the unread window', read(['channel-unread-window', CHANNEL], {})],
    ['the channel', read([`/api/workspaces/acme/channels/${CHANNEL}`], {})],
    [
      'channels of a project',
      read(['/api/workspaces/acme/projects/WEB/channels'], [{ id: CHANNEL }]),
    ],
    ['direct messages', read(['/api/workspaces/acme/direct-messages'], [{ channelId: CHANNEL }])],
  ])('a read of %s: the channel is asked for', async (_, during) => {
    expect(await requestsWith(during)).toEqual(['leave', 'read']);
  });

  it.each([
    ['a thread of another channel', read(['thread', 'other', 'root'], {})],
    ['a list without it', read(['/api/workspaces/acme/projects/WEB/channels'], [{ id: 'other' }])],
    [
      'data that this tab wrote itself',
      (queryClient: QueryClient) =>
        queryClient.setQueryData([`/api/workspaces/acme/channels/${CHANNEL}`], { id: CHANNEL }),
    ],
  ])('not %s', async (_, during) => {
    expect(await requestsWith(during)).toEqual(['leave']);
  });
});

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
