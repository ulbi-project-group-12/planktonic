import { WorkspaceSlug } from '@app/contracts';
import { Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { Server, Socket } from 'socket.io';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INSTANCE_ID } from '../../core/instance/instance-id.provider.js';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import { UserRateLimits } from '../../core/rate-limit/user-rate-limits.js';
import { AccessService } from '../../core/access/access.service.js';
import { AccessTokenVerifier } from '../auth/access-token.verifier.js';
import { RealtimeDebugController } from './realtime-debug.controller.js';
import { PresenceService } from '../../core/realtime/presence/presence.service.js';
import { RealtimeGateway, type SocketData } from './realtime.gateway.js';
import { DEBUG_EVENT, DEBUG_ROOM, RealtimeService, SESSION_CHECK_MS } from './realtime.service.js';
import { TypingHandlers } from './typing.gateway-handlers.js';

// Socket.IO middleware runs outside Nest's filters, so the gateway reports its own failures
// (UL-176). The SDK is replaced: the tests check what reaches it, nothing is sent.
const sentry = vi.hoisted(() => ({
  captureException: vi.fn(),
  setTag: vi.fn(),
}));
vi.mock('@sentry/nestjs', () => ({
  captureException: sentry.captureException,
  withScope: (callback: (scope: { setTag: typeof sentry.setTag }) => void) => {
    callback({ setTag: sentry.setTag });
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  sentry.captureException.mockClear();
  sentry.setTag.mockClear();
});

const CHANNEL_A = '00000000-0000-7000-8000-00000000000a';
const CHANNEL_B = '00000000-0000-7000-8000-00000000000b';
const USER_ID = '00000000-0000-7000-8000-000000000002';
const SESSION_ID = '00000000-0000-7000-8000-000000000005';
const TOKEN = 'access-token';
const access = {
  user: { id: USER_ID, name: 'Ada', email: 'ada@example.com', tz: 'UTC', emailVerified: true },
  sessionId: SESSION_ID,
};

/** The same session before the address is confirmed (UL-158). */
const unverifiedAccess = {
  ...access,
  user: { ...access.user, emailVerified: false },
};

/** The reader sessions `publishToChannel` reads; the handshake reads no channel at all. */
function accessWith(sessions: string[]) {
  return {
    provide: AccessService,
    useValue: { listReaderSessionIds: vi.fn().mockResolvedValue(sessions) },
  };
}

const ROOMS = [`user:${USER_ID}`, `session:${SESSION_ID}`];

type Middleware = (socket: Socket, next: (error?: Error) => void) => void;

interface Handshake {
  /** What the client put into `socket.auth`; the default is a token the verifier accepts. */
  auth?: unknown;
  /** The verifier's answer; the default accepts `TOKEN` only. */
  verify?: (
    token: string | undefined,
  ) => Promise<(typeof access & { impersonation?: unknown }) | null>;
  accessProvider?: ReturnType<typeof accessWith>;
  join?: (rooms: string[]) => unknown;
}

/** Builds the gateway and runs its connection middleware for one fake socket. */
async function realtimeWith(
  env: { NODE_ENV?: string; REALTIME_DEBUG?: boolean },
  {
    auth = { token: TOKEN },
    verify = (token) => Promise.resolve(token === TOKEN ? access : null),
    accessProvider = accessWith([]),
    join = vi.fn(),
  }: Handshake = {},
) {
  const verifier = { verify: vi.fn(verify) };
  const presence = {
    connected: vi.fn().mockResolvedValue(undefined),
    disconnected: vi.fn().mockResolvedValue(undefined),
    startHeartbeat: vi.fn(),
  };
  const limits = { consume: vi.fn().mockResolvedValue({ allowed: true }) };
  const moduleRef = await Test.createTestingModule({
    controllers: [RealtimeDebugController],
    providers: [
      RealtimeGateway,
      RealtimeService,
      TypingHandlers,
      accessProvider,
      { provide: AccessTokenVerifier, useValue: verifier },
      { provide: INSTANCE_ID, useValue: 'test-api-1' },
      { provide: ConfigService, useValue: { get: (key: keyof typeof env) => env[key] } },
      MetricsService,
      { provide: PresenceService, useValue: presence },
      { provide: UserRateLimits, useValue: limits },
    ],
  }).compile();
  const gateway = moduleRef.get(RealtimeGateway);
  const metrics = moduleRef.get(MetricsService);
  const controller = moduleRef.get(RealtimeDebugController);
  const emit = vi.fn();
  const to = vi.fn(() => ({ emit }));
  const use = vi.fn();
  const on = vi.fn();
  gateway.afterInit({ to, use, on } as unknown as Server);
  expect(use).toHaveBeenCalledOnce();
  const socket = {
    id: 'socket-1',
    join,
    use: vi.fn(),
    handshake: { auth },
    data: {} as Partial<SocketData>,
  };
  const nextError = await new Promise<Error | undefined>((resolve) => {
    (use.mock.calls[0]![0] as Middleware)(socket as unknown as Socket, resolve);
  });
  /** The socket's own `disconnect` listeners, which Socket.IO runs once it is gone. */
  const disconnectListeners: (() => void)[] = [];
  /** `socket.on` of the registered socket: the client event handlers the gateway binds. */
  const socketOn = vi.fn();
  const disconnected = () => {
    for (const listener of disconnectListeners.splice(0)) listener();
  };
  /** Runs the `connection` handler, as Socket.IO does once the socket is registered. */
  const socketUse = vi.fn();
  const connected = async () => {
    const onConnection = on.mock.calls.find(([event]) => event === 'connection')?.[1] as
      ((socket: unknown) => void) | undefined;
    const disconnect = vi.fn();
    const once = (event: string, listener: () => void) => {
      if (event === 'disconnect') disconnectListeners.push(listener);
    };
    onConnection?.({ ...socket, connected: true, disconnect, once, on: socketOn, use: socketUse });
    await vi.waitFor(() => {
      expect(verifier.verify.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    await Promise.resolve();
    return disconnect;
  };
  return {
    moduleRef,
    controller,
    join,
    nextError,
    emit,
    to,
    socket,
    verifier,
    accessProvider,
    connected,
    disconnected,
    metrics,
    socketOn,
    presence,
    limits,
    socketUse,
  };
}

describe('Realtime debug access', () => {
  it.each([
    { NODE_ENV: 'production' },
    { NODE_ENV: 'development' },
    {},
    { NODE_ENV: 'production', REALTIME_DEBUG: false },
  ])('does not join the debug room, broadcast or answer the trigger with %j', async (env) => {
    const { moduleRef, controller, join, nextError, to, emit } = await realtimeWith(env);
    try {
      expect(() => controller.ping()).toThrow(NotFoundException);
      expect(join).toHaveBeenCalledExactlyOnceWith(ROOMS);
      expect(nextError).toBeUndefined();
      expect(to).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    } finally {
      await moduleRef.close();
    }
  });

  it.each([{ NODE_ENV: 'test' }, { NODE_ENV: 'production', REALTIME_DEBUG: true }])(
    'joins the debug room server-side and broadcasts the sender instanceId with %j',
    async (env) => {
      const { moduleRef, controller, join, to, emit } = await realtimeWith(env);
      try {
        expect(join).toHaveBeenCalledExactlyOnceWith([...ROOMS, DEBUG_ROOM]);
        expect(controller.ping()).toEqual({ instanceId: 'test-api-1' });
        expect(to).toHaveBeenCalledExactlyOnceWith(DEBUG_ROOM);
        expect(emit).toHaveBeenCalledExactlyOnceWith(DEBUG_EVENT, { instanceId: 'test-api-1' });
      } finally {
        await moduleRef.close();
      }
    },
  );
});

describe('Socket handshake auth', () => {
  it.each([
    ['no auth at all', null],
    ['an empty auth object', {}],
    ['an empty token', { token: '' }],
    ['a token that is not a string', { token: 42 }],
    ['a token the verifier rejects', { token: 'forged' }],
  ])('refuses %s with auth.unauthorized and joins nothing', async (_name, auth) => {
    const { moduleRef, join, nextError, socket } = await realtimeWith(
      { NODE_ENV: 'test' },
      { auth },
    );
    try {
      expect(nextError).toMatchObject({
        message: 'Unauthorized',
        data: { code: 'auth.unauthorized' },
      });
      expect(join).not.toHaveBeenCalled();
      expect(socket.data).toEqual({});
      expect(sentry.captureException).not.toHaveBeenCalled();
    } finally {
      await moduleRef.close();
    }
  });

  it('refuses an unconfirmed account with auth.email_not_verified and joins nothing', async () => {
    const { moduleRef, join, nextError, socket } = await realtimeWith(
      { NODE_ENV: 'test' },
      { verify: (token) => Promise.resolve(token === TOKEN ? unverifiedAccess : null) },
    );
    try {
      expect(nextError).toMatchObject({
        data: { code: 'auth.email_not_verified' },
      });
      expect(join).not.toHaveBeenCalled();
      expect(socket.data).toEqual({});
      expect(sentry.captureException).not.toHaveBeenCalled();
    } finally {
      await moduleRef.close();
    }
  });

  it('does not ask the verifier when the handshake carries no usable token', async () => {
    const { moduleRef, verifier } = await realtimeWith({ NODE_ENV: 'test' }, { auth: {} });
    try {
      expect(verifier.verify).not.toHaveBeenCalled();
    } finally {
      await moduleRef.close();
    }
  });

  it('keeps who the socket is on socket.data', async () => {
    const { moduleRef, socket, verifier, nextError } = await realtimeWith({
      NODE_ENV: 'production',
    });
    try {
      expect(nextError).toBeUndefined();
      expect(verifier.verify).toHaveBeenCalledExactlyOnceWith(TOKEN);
      expect(socket.data).toEqual({ userId: USER_ID, sessionId: SESSION_ID });
    } finally {
      await moduleRef.close();
    }
  });

  it('answers service.unavailable, not unauthorized, when the token check itself fails', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { moduleRef, join, nextError } = await realtimeWith(
      { NODE_ENV: 'test' },
      { verify: () => Promise.reject(new Error('db down')) },
    );
    try {
      expect(nextError).toMatchObject({ data: { code: 'service.unavailable' } });
      expect(join).not.toHaveBeenCalled();
      expect(sentry.captureException).toHaveBeenCalledExactlyOnceWith(new Error('db down'), {
        mechanism: { handled: true, type: 'auto.function.nestjs.realtime_gateway' },
      });
      expect(sentry.setTag.mock.calls).toEqual([
        ['context', 'ws'],
        ['stage', 'handshake'],
      ]);
    } finally {
      await moduleRef.close();
    }
  });
});

describe('Rooms on connect', () => {
  it('joins only the user and session rooms before the connection completes', async () => {
    const { moduleRef, join, nextError } = await realtimeWith({ NODE_ENV: 'production' });
    try {
      expect(join).toHaveBeenCalledExactlyOnceWith(ROOMS);
      expect(nextError).toBeUndefined();
    } finally {
      await moduleRef.close();
    }
  });

  it('checks the session again once the socket is registered, and keeps a live one', async () => {
    const { moduleRef, connected, verifier } = await realtimeWith({ NODE_ENV: 'production' });
    try {
      const disconnect = await connected();
      expect(verifier.verify.mock.calls).toEqual([[TOKEN], [TOKEN]]);
      expect(disconnect).not.toHaveBeenCalled();
    } finally {
      await moduleRef.close();
    }
  });

  it('binds the typing handler on the registered socket (UL-240)', async () => {
    const { moduleRef, connected, socketOn } = await realtimeWith({ NODE_ENV: 'production' });
    try {
      await connected();
      expect(socketOn).toHaveBeenCalledExactlyOnceWith('typing', expect.any(Function));
    } finally {
      await moduleRef.close();
    }
  });

  it("limits the admitted socket's client events by its user (UL-417)", async () => {
    const { moduleRef, connected, socketUse, limits } = await realtimeWith({
      NODE_ENV: 'production',
    });
    try {
      await connected();
      expect(socketUse).toHaveBeenCalledOnce();
      const middleware = socketUse.mock.calls[0]![0] as (
        packet: unknown[],
        next: (error?: Error) => void,
      ) => void;
      await new Promise<void>((resolve) => {
        middleware(['typing', { channelId: CHANNEL_A }], () => {
          resolve();
        });
      });
      expect(limits.consume).toHaveBeenCalledWith('typing', USER_ID);
    } finally {
      await moduleRef.close();
    }
  });

  it('counts an admitted socket in ws_connections until it disconnects', async () => {
    const { moduleRef, connected, disconnected, metrics } = await realtimeWith({
      NODE_ENV: 'production',
    });
    const open = async () => (await metrics.wsConnections.get()).values[0]?.value;
    try {
      expect(await open()).toBe(0);
      await connected();
      expect(await open()).toBe(1);
      disconnected();
      expect(await open()).toBe(0);
      // Socket.IO emits `disconnect` once; a second one must not take the gauge below zero.
      disconnected();
      expect(await open()).toBe(0);
    } finally {
      await moduleRef.close();
    }
  });

  it('reports an admitted socket to presence when it opens and when it closes', async () => {
    const { moduleRef, connected, disconnected, presence } = await realtimeWith({
      NODE_ENV: 'production',
    });
    try {
      expect(presence.startHeartbeat).toHaveBeenCalledOnce();
      await connected();
      await vi.waitFor(() => {
        expect(presence.connected).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'socket-1' }),
        );
      });
      expect(presence.disconnected).not.toHaveBeenCalled();
      disconnected();
      expect(presence.disconnected).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'socket-1' }),
      );
    } finally {
      await moduleRef.close();
    }
  });

  it('reports nothing to presence for a socket the re-check drops (UL-237)', async () => {
    const answers = [access, null];
    const { moduleRef, connected, disconnected, presence } = await realtimeWith(
      { NODE_ENV: 'production' },
      { verify: () => Promise.resolve(answers.shift() ?? null) },
    );
    try {
      const disconnect = await connected();
      await vi.waitFor(() => {
        expect(disconnect).toHaveBeenCalledWith(true);
      });
      disconnected();
      await Promise.resolve();
      expect(presence.connected).not.toHaveBeenCalled();
      expect(presence.disconnected).not.toHaveBeenCalled();
    } finally {
      await moduleRef.close();
    }
  });

  it('never reports an impersonation socket to presence: the admin is not the user (ADR-0007 §7.5)', async () => {
    const impersonation = { ...access, impersonation: { impersonationId: 'imp-1' } };
    const { moduleRef, connected, disconnected, presence, socket, nextError } = await realtimeWith(
      { NODE_ENV: 'production' },
      { verify: (token) => Promise.resolve(token === TOKEN ? impersonation : null) },
    );
    try {
      expect(nextError).toBeUndefined();
      expect(socket.data).toMatchObject({ userId: USER_ID, impersonating: true });
      await connected();
      disconnected();
      expect(presence.connected).not.toHaveBeenCalled();
      expect(presence.disconnected).not.toHaveBeenCalled();
    } finally {
      await moduleRef.close();
    }
  });

  it('does not count a socket the handshake refused', async () => {
    const { moduleRef, nextError, metrics } = await realtimeWith(
      { NODE_ENV: 'production' },
      { auth: {} },
    );
    try {
      expect(nextError).toBeDefined();
      // Socket.IO never emits `connection` for it, so nothing was counted.
      expect((await metrics.wsConnections.get()).values[0]?.value).toBe(0);
    } finally {
      await moduleRef.close();
    }
  });

  it.each([
    ['revoked while the middleware ran', () => Promise.resolve(null), false],
    ['that cannot be checked any more', () => Promise.reject(new Error('db down')), true],
  ])('disconnects a registered socket whose session was %s', async (_name, recheck, reported) => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    let checks = 0;
    const { moduleRef, connected, nextError } = await realtimeWith(
      { NODE_ENV: 'production' },
      { verify: () => (++checks === 1 ? Promise.resolve(access) : recheck()) },
    );
    try {
      expect(nextError).toBeUndefined();
      const disconnect = await connected();
      await vi.waitFor(() => {
        expect(disconnect).toHaveBeenCalledExactlyOnceWith(true);
      });
      // A revoked session is a verdict; only a check that failed is an error worth reporting.
      expect(sentry.captureException).toHaveBeenCalledTimes(reported ? 1 : 0);
      if (reported) expect(sentry.setTag).toHaveBeenCalledWith('stage', 'recheck');
    } finally {
      await moduleRef.close();
    }
  });

  it('refuses the connection when the room join fails', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const join = vi.fn().mockRejectedValue(new Error('join failed'));
    const { moduleRef, nextError } = await realtimeWith({ NODE_ENV: 'test' }, { join });
    try {
      expect(nextError).toMatchObject({ data: { code: 'service.unavailable' } });
      expect(sentry.captureException).toHaveBeenCalledExactlyOnceWith(
        new Error('join failed'),
        expect.anything(),
      );
    } finally {
      await moduleRef.close();
    }
  });
});

describe('RealtimeService as RealtimePublisher', () => {
  async function publisher(readers: () => Promise<string[]> = () => Promise.resolve([])) {
    const listReaderSessionIds = vi.fn(readers);
    const moduleRef = await Test.createTestingModule({
      providers: [
        RealtimeService,
        { provide: AccessService, useValue: { listReaderSessionIds } },
        { provide: INSTANCE_ID, useValue: 'test-api-1' },
        { provide: ConfigService, useValue: { get: () => undefined } },
        MetricsService,
      ],
    }).compile();
    return { moduleRef, realtime: moduleRef.get(RealtimeService), listReaderSessionIds };
  }

  const event = {
    message: {
      id: '00000000-0000-7000-8000-000000000003',
      seq: '1',
      channelId: CHANNEL_A,
      authorId: '00000000-0000-7000-8000-000000000002',
      clientMsgId: '019a8f00-0000-7000-8000-000000000004',
      body: 'hi',
      createdAt: '2026-11-18T10:00:00.000Z',
      version: 1,
      editedAt: null,
      deletedAt: null,
      deletedByModerator: false,
    },
  };

  it('emits the event to the given room', async () => {
    const { moduleRef, realtime } = await publisher();
    try {
      const emit = vi.fn();
      const to = vi.fn(() => ({ emit }));
      realtime.bindServer({ to } as unknown as Server);

      realtime.publish(`user:${USER_ID}`, 'channel:removed', { channelIds: [CHANNEL_A] });

      expect(to).toHaveBeenCalledExactlyOnceWith([`user:${USER_ID}`]);
      expect(emit).toHaveBeenCalledExactlyOnceWith('channel:removed', { channelIds: [CHANNEL_A] });
    } finally {
      await moduleRef.close();
    }
  });

  it('sends a channel event to the live sessions of the readers it reads at emit time', async () => {
    const OTHER = '00000000-0000-7000-8000-0000000000FF';
    const { moduleRef, realtime, listReaderSessionIds } = await publisher(() =>
      Promise.resolve([SESSION_ID, OTHER]),
    );
    try {
      const emit = vi.fn();
      const to = vi.fn(() => ({ emit }));
      realtime.bindServer({ to } as unknown as Server);

      await realtime.publishToChannel(CHANNEL_B, 'message:new', event);

      expect(listReaderSessionIds).toHaveBeenCalledExactlyOnceWith(CHANNEL_B);
      // One emit for every session: a socket in several of the rooms still gets it once.
      expect(to).toHaveBeenCalledExactlyOnceWith([
        `session:${SESSION_ID}`,
        `session:${OTHER.toLowerCase()}`,
      ]);
      expect(emit).toHaveBeenCalledExactlyOnceWith('message:new', event);
    } finally {
      await moduleRef.close();
    }
  });

  it.each([
    ['nobody may read the channel', () => Promise.resolve([])],
    ['the readers cannot be read', () => Promise.reject(new Error('db down'))],
  ])('sends a channel event to nobody when %s', async (_name, readers) => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { moduleRef, realtime } = await publisher(readers);
    try {
      const to = vi.fn(() => ({ emit: vi.fn() }));
      realtime.bindServer({ to } as unknown as Server);

      await expect(
        realtime.publishToChannel(CHANNEL_A, 'message:new', event),
      ).resolves.toBeUndefined();
      expect(to).not.toHaveBeenCalled();
    } finally {
      await moduleRef.close();
    }
  });

  it('disconnects a session on this replica first, then through the adapter', async () => {
    const { moduleRef, realtime } = await publisher();
    try {
      const calls: string[] = [];
      const local = vi.fn((name: string) => ({
        disconnectSockets: () => {
          calls.push(`local:${name}`);
        },
      }));
      const adapter = {
        disconnectSockets: vi.fn((opts: { rooms: Set<string> }) => {
          calls.push(`cluster:${[...opts.rooms].join()}`);
          return Promise.resolve();
        }),
      };
      realtime.bindServer({ local: { in: local }, of: () => ({ adapter }) } as unknown as Server);

      realtime.disconnectSession(SESSION_ID.toUpperCase());

      expect(calls).toEqual([`local:session:${SESSION_ID}`, `cluster:session:${SESSION_ID}`]);
    } finally {
      await moduleRef.close();
    }
  });

  it('logs a cross-replica disconnect the adapter rejects, without throwing', async () => {
    const { moduleRef, realtime } = await publisher();
    try {
      const logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const adapter = {
        disconnectSockets: () => Promise.reject(new Error('redis down')),
      };
      realtime.bindServer({
        local: { in: () => ({ disconnectSockets: vi.fn() }) },
        of: () => ({ adapter }),
      } as unknown as Server);

      expect(() => {
        realtime.disconnectSession(SESSION_ID);
      }).not.toThrow();
      await vi.waitFor(() => {
        expect(logError).toHaveBeenCalledOnce();
      });
    } finally {
      await moduleRef.close();
    }
  });

  it('drops the event without throwing before the server is bound or when emit throws synchronously', async () => {
    const { moduleRef, realtime } = await publisher();
    try {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      expect(() => {
        realtime.publish('user:x', 'message:new', event);
      }).not.toThrow();

      const to = vi.fn(() => ({
        emit: () => {
          throw new Error('adapter down');
        },
      }));
      realtime.bindServer({ to } as unknown as Server);
      expect(() => {
        realtime.publish('user:x', 'message:new', event);
      }).not.toThrow();
    } finally {
      await moduleRef.close();
    }
  });
});

describe('the check of ended sessions (UL-810)', () => {
  const ENDED = '00000000-0000-7000-8000-0000000000e1';

  /** The gateway started over open sockets of these sessions, with the timers faked. */
  async function started(sessionIds: string[], live: (ids: string[]) => Promise<string[]>) {
    vi.useFakeTimers();
    const listLiveSessionIds = vi.fn(live);
    const { moduleRef } = await realtimeWith(
      {},
      {
        accessProvider: { provide: AccessService, useValue: { listLiveSessionIds } } as never,
      },
    );
    const disconnectSockets = vi.fn();
    const local = vi.fn<(room: string) => unknown>(() => ({ disconnectSockets }));
    const sockets = new Map(
      sessionIds.map((sessionId, index) => [String(index), { data: { sessionId } }]),
    );
    moduleRef.get(RealtimeService).bindServer({
      of: () => ({ sockets }),
      local: { in: local },
    } as unknown as Server);
    const failures = async () =>
      (await moduleRef.get(MetricsService).sessionCheckFailures.get()).values[0]?.value;
    return { moduleRef, listLiveSessionIds, local, disconnectSockets, failures };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks once per round for all sockets and disconnects only the ended sessions, here', async () => {
    const t = await started([SESSION_ID, SESSION_ID, ENDED], () => Promise.resolve([SESSION_ID]));
    try {
      await vi.advanceTimersByTimeAsync(SESSION_CHECK_MS);
      // Two tabs of one session are one id.
      expect(t.listLiveSessionIds).toHaveBeenCalledExactlyOnceWith([SESSION_ID, ENDED]);
      expect(t.local).toHaveBeenCalledExactlyOnceWith(`session:${ENDED}`);
      expect(t.disconnectSockets).toHaveBeenCalledOnce();
    } finally {
      await t.moduleRef.close();
    }
  });

  it('keeps the sockets when the database does not answer, and asks again', async () => {
    const logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    let up = false;
    const t = await started([SESSION_ID, ENDED], () =>
      up ? Promise.resolve([SESSION_ID]) : Promise.reject(new Error('db down')),
    );
    try {
      await vi.advanceTimersByTimeAsync(SESSION_CHECK_MS);
      expect(logError).toHaveBeenCalledOnce();
      expect(t.local).not.toHaveBeenCalled();
      expect(await t.failures()).toBe(1);
      up = true;
      await vi.advanceTimersByTimeAsync(SESSION_CHECK_MS);
      expect(t.local).toHaveBeenCalledExactlyOnceWith(`session:${ENDED}`);
      expect(await t.failures()).toBe(1);
    } finally {
      await t.moduleRef.close();
    }
  });

  it('checks again while an earlier round has no answer, with at most two waiting', async () => {
    const logWarn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const rounds: ((live: string[]) => void)[] = [];
    const t = await started(
      [SESSION_ID, ENDED],
      () => new Promise((resolve) => rounds.push(resolve)),
    );
    try {
      // The first query never returns; the next round finds the ended session without it.
      await vi.advanceTimersByTimeAsync(SESSION_CHECK_MS * 2);
      expect(rounds).toHaveLength(2);
      rounds[1]!([SESSION_ID]);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.local).toHaveBeenCalledExactlyOnceWith(`session:${ENDED}`);

      // A second stuck query fills the limit: no third connection is taken.
      await vi.advanceTimersByTimeAsync(SESSION_CHECK_MS * 3);
      expect(rounds).toHaveLength(3);
      expect(logWarn).toHaveBeenCalledTimes(2);
      expect(await t.failures()).toBe(2);

      // Any of them settling lets the checks go on.
      rounds[0]!([SESSION_ID, ENDED]);
      await vi.advanceTimersByTimeAsync(SESSION_CHECK_MS);
      expect(rounds).toHaveLength(4);
    } finally {
      await t.moduleRef.close();
    }
  });

  it('asks nothing without sockets or after shutdown', async () => {
    const idle = await started([], () => Promise.resolve([]));
    await vi.advanceTimersByTimeAsync(SESSION_CHECK_MS);
    expect(idle.listLiveSessionIds).not.toHaveBeenCalled();
    await idle.moduleRef.close();

    const closed = await started([SESSION_ID], () => Promise.resolve([SESSION_ID]));
    await closed.moduleRef.close();
    await vi.advanceTimersByTimeAsync(SESSION_CHECK_MS);
    expect(closed.listLiveSessionIds).not.toHaveBeenCalled();
  });
});

describe('RealtimeService.publishToTaskReaders (UL-285)', () => {
  const PROJECT = '00000000-0000-7000-8000-0000000000a1';
  const BOTH = '00000000-0000-7000-8000-0000000000b1';
  const TASK_ONLY = '00000000-0000-7000-8000-0000000000b2';
  const workspaceSlug = WorkspaceSlug.parse('acme');
  const task = { key: 'WEB-1', projectKey: 'WEB', title: 'Fix login', status: 'DONE' as const };

  async function publisher() {
    // The access query does the channel filter itself (one SQL snapshot); the stub mirrors it.
    const listProjectTaskReaderSessionIds = vi.fn((_projectId: string, channelId?: string) =>
      Promise.resolve(channelId === undefined ? [BOTH, TASK_ONLY] : [BOTH]),
    );
    const listReaderSessionIds = vi.fn(() => Promise.resolve([] as string[]));
    const moduleRef = await Test.createTestingModule({
      providers: [
        RealtimeService,
        {
          provide: AccessService,
          useValue: { listProjectTaskReaderSessionIds, listReaderSessionIds },
        },
        { provide: INSTANCE_ID, useValue: 'test-api-1' },
        { provide: ConfigService, useValue: { get: () => undefined } },
        MetricsService,
      ],
    }).compile();
    const emit = vi.fn();
    const to = vi.fn(() => ({ emit }));
    const realtime = moduleRef.get(RealtimeService);
    realtime.bindServer({ to } as unknown as Server);
    return { moduleRef, realtime, to, emit, listProjectTaskReaderSessionIds, listReaderSessionIds };
  }

  it('sends task:updated to the live sessions of the project task readers', async () => {
    const { moduleRef, realtime, to, emit, listProjectTaskReaderSessionIds } = await publisher();
    try {
      await realtime.publishToTaskReaders({ projectId: PROJECT }, 'task:updated', {
        workspaceSlug,
        task,
        version: 2,
      });
      expect(listProjectTaskReaderSessionIds).toHaveBeenCalledExactlyOnceWith(PROJECT, undefined);
      expect(to).toHaveBeenCalledExactlyOnceWith([`session:${BOTH}`, `session:${TASK_ONLY}`]);
      expect(emit).toHaveBeenCalledExactlyOnceWith('task:updated', {
        workspaceSlug,
        task,
        version: 2,
      });
    } finally {
      await moduleRef.close();
    }
  });

  it('sends task:created only to sessions that read both the channel and the tasks', async () => {
    const { moduleRef, realtime, to, listProjectTaskReaderSessionIds, listReaderSessionIds } =
      await publisher();
    try {
      await realtime.publishToTaskReaders(
        { projectId: PROJECT, channelId: CHANNEL_A },
        'task:created',
        {
          workspaceSlug,
          channelId: CHANNEL_A,
          messageId: '00000000-0000-7000-8000-0000000000c1',
          task,
          version: 1,
        },
      );
      expect(listProjectTaskReaderSessionIds).toHaveBeenCalledExactlyOnceWith(PROJECT, CHANNEL_A);
      expect(listReaderSessionIds).not.toHaveBeenCalled();
      expect(to).toHaveBeenCalledExactlyOnceWith([`session:${BOTH}`]);
    } finally {
      await moduleRef.close();
    }
  });

  it('drops the event without throwing when the readers cannot be read', async () => {
    const { moduleRef, realtime, to, listProjectTaskReaderSessionIds } = await publisher();
    try {
      vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      listProjectTaskReaderSessionIds.mockRejectedValueOnce(new Error('db down'));
      await expect(
        realtime.publishToTaskReaders({ projectId: PROJECT }, 'task:updated', {
          workspaceSlug,
          task,
          version: 2,
        }),
      ).resolves.toBeUndefined();
      expect(to).not.toHaveBeenCalled();
    } finally {
      await moduleRef.close();
    }
  });
});

describe('RealtimeService.publishToPeople (UL-330)', () => {
  const PERSON = '00000000-0000-7000-8000-0000000000b1';
  const scope = {
    channelId: CHANNEL_A,
    projectRepoId: '00000000-0000-7000-8000-0000000000d1',
  };
  const payload = { workspaceSlug: WorkspaceSlug.parse('acme'), channelId: CHANNEL_A };

  async function publisher(listPeopleSessionIds: () => Promise<string[]>) {
    const access = {
      listPeopleSessionIds: vi.fn(listPeopleSessionIds),
      listReaderSessionIds: vi.fn(() => Promise.resolve(['a support session'])),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        RealtimeService,
        { provide: AccessService, useValue: access },
        { provide: INSTANCE_ID, useValue: 'test-api-1' },
        { provide: ConfigService, useValue: { get: () => undefined } },
        MetricsService,
      ],
    }).compile();
    const to = vi.fn(() => ({ emit: vi.fn() }));
    const server = { to, local: { to } };
    moduleRef.get(RealtimeService).bindServer(server as unknown as Server);
    return { moduleRef, realtime: moduleRef.get(RealtimeService), to, access };
  }

  it('sends to the sessions of the people, here and from the relay', async () => {
    const { moduleRef, realtime, to, access } = await publisher(() => Promise.resolve([PERSON]));
    try {
      await realtime.publishToPeople(scope, 'channel:changed', payload);
      await realtime.emitLocalToPeople(scope, 'channel:changed', payload);
      expect(access.listPeopleSessionIds.mock.calls).toEqual([[scope], [scope]]);
      expect(access.listReaderSessionIds).not.toHaveBeenCalled();
      expect(to.mock.calls).toEqual([[[`session:${PERSON}`]], [[`session:${PERSON}`]]]);
    } finally {
      await moduleRef.close();
    }
  });

  it.each([
    ['there is nobody', () => Promise.resolve([])],
    ['they cannot be read', () => Promise.reject(new Error('db down'))],
  ])('sends nothing when %s', async (_, list) => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { moduleRef, realtime, to } = await publisher(list);
    try {
      // An emit to an empty list of rooms would go to every socket.
      await realtime.publishToPeople(scope, 'channel:changed', payload);
      await realtime.emitLocalToPeople(scope, 'channel:changed', payload);
      expect(to).not.toHaveBeenCalled();
    } finally {
      await moduleRef.close();
    }
  });
});
