import { Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { Server, Socket } from 'socket.io';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INSTANCE_ID } from '../../core/instance/instance-id.provider.js';
import { AccessService } from '../../core/access/access.service.js';
import { AccessTokenVerifier } from '../auth/access-token.verifier.js';
import { RealtimeDebugController } from './realtime-debug.controller.js';
import { RealtimeGateway, type SocketData } from './realtime.gateway.js';
import { DEBUG_EVENT, DEBUG_ROOM, RealtimeService } from './realtime.service.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const CHANNEL_A = '00000000-0000-7000-8000-00000000000a';
const CHANNEL_B = '00000000-0000-7000-8000-00000000000b';
const USER_ID = '00000000-0000-7000-8000-000000000002';
const SESSION_ID = '00000000-0000-7000-8000-000000000005';
const TOKEN = 'access-token';
const access = {
  user: { id: USER_ID, name: 'Ada', email: 'ada@example.com', tz: 'UTC' },
  sessionId: SESSION_ID,
};

function accessWith(ids: string[]) {
  return {
    provide: AccessService,
    useValue: { listAllReadableChannelIds: vi.fn().mockResolvedValue(ids) },
  };
}

type Middleware = (socket: Socket, next: (error?: Error) => void) => void;

interface Handshake {
  /** What the client put into `socket.auth`; the default is a token the verifier accepts. */
  auth?: unknown;
  /** The verifier's answer; the default accepts `TOKEN` only. */
  verify?: (token: string | undefined) => Promise<typeof access | null>;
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
  const moduleRef = await Test.createTestingModule({
    controllers: [RealtimeDebugController],
    providers: [
      RealtimeGateway,
      RealtimeService,
      accessProvider,
      { provide: AccessTokenVerifier, useValue: verifier },
      { provide: INSTANCE_ID, useValue: 'test-api-1' },
      { provide: ConfigService, useValue: { get: (key: keyof typeof env) => env[key] } },
    ],
  }).compile();
  const gateway = moduleRef.get(RealtimeGateway);
  const controller = moduleRef.get(RealtimeDebugController);
  const emit = vi.fn();
  const to = vi.fn(() => ({ emit }));
  const use = vi.fn();
  gateway.afterInit({ to, use } as unknown as Server);
  expect(use).toHaveBeenCalledOnce();
  const socket = { id: 'socket-1', join, handshake: { auth }, data: {} as Partial<SocketData> };
  const nextError = await new Promise<Error | undefined>((resolve) => {
    (use.mock.calls[0]![0] as Middleware)(socket as unknown as Socket, resolve);
  });
  return { moduleRef, controller, join, nextError, emit, to, socket, verifier, accessProvider };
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
      expect(join).toHaveBeenCalledExactlyOnceWith([`user:${USER_ID}`]);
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
        expect(join).toHaveBeenCalledExactlyOnceWith([`user:${USER_ID}`, DEBUG_ROOM]);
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
    const { moduleRef, join, nextError, socket, accessProvider } = await realtimeWith(
      { NODE_ENV: 'test' },
      { auth },
    );
    try {
      expect(nextError).toMatchObject({
        message: 'Unauthorized',
        data: { code: 'auth.unauthorized' },
      });
      expect(join).not.toHaveBeenCalled();
      expect(accessProvider.useValue.listAllReadableChannelIds).not.toHaveBeenCalled();
      expect(socket.data).toEqual({});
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

  it('keeps who the socket is on socket.data and looks rooms up for that user', async () => {
    const { moduleRef, socket, verifier, accessProvider, nextError } = await realtimeWith({
      NODE_ENV: 'production',
    });
    try {
      expect(nextError).toBeUndefined();
      expect(verifier.verify).toHaveBeenCalledExactlyOnceWith(TOKEN);
      expect(socket.data).toEqual({ userId: USER_ID, sessionId: SESSION_ID });
      expect(accessProvider.useValue.listAllReadableChannelIds).toHaveBeenCalledExactlyOnceWith({
        id: USER_ID,
      });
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
    } finally {
      await moduleRef.close();
    }
  });
});

describe('Rooms on connect', () => {
  it('joins the user room and every readable channel room before the connection completes', async () => {
    const { moduleRef, join, nextError } = await realtimeWith(
      { NODE_ENV: 'production' },
      { accessProvider: accessWith([CHANNEL_A, CHANNEL_B]) },
    );
    try {
      expect(join).toHaveBeenCalledExactlyOnceWith([
        `user:${USER_ID}`,
        `channel:${CHANNEL_A}`,
        `channel:${CHANNEL_B}`,
      ]);
      expect(nextError).toBeUndefined();
    } finally {
      await moduleRef.close();
    }
  });

  it('refuses the connection when the room join fails', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const join = vi.fn().mockRejectedValue(new Error('join failed'));
    const { moduleRef, nextError } = await realtimeWith(
      { NODE_ENV: 'test' },
      { accessProvider: accessWith([CHANNEL_A]), join },
    );
    try {
      expect(nextError).toMatchObject({ data: { code: 'service.unavailable' } });
    } finally {
      await moduleRef.close();
    }
  });

  it('refuses the connection without joining when the channel lookup fails', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const failing = {
      provide: AccessService,
      useValue: { listAllReadableChannelIds: vi.fn().mockRejectedValue(new Error('db down')) },
    };
    const { moduleRef, join, nextError } = await realtimeWith(
      { NODE_ENV: 'test' },
      { accessProvider: failing },
    );
    try {
      expect(join).not.toHaveBeenCalled();
      expect(nextError).toMatchObject({ data: { code: 'service.unavailable' } });
    } finally {
      await moduleRef.close();
    }
  });
});

describe('RealtimeService as RealtimePublisher', () => {
  async function publisher() {
    const moduleRef = await Test.createTestingModule({
      providers: [
        RealtimeService,
        { provide: INSTANCE_ID, useValue: 'test-api-1' },
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    }).compile();
    return { moduleRef, realtime: moduleRef.get(RealtimeService) };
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
    },
  };

  it('emits the event to the given room', async () => {
    const { moduleRef, realtime } = await publisher();
    try {
      const emit = vi.fn();
      const to = vi.fn(() => ({ emit }));
      realtime.bindServer({ to } as unknown as Server);

      realtime.publish(`channel:${CHANNEL_A}`, 'message:new', event);

      expect(to).toHaveBeenCalledExactlyOnceWith(`channel:${CHANNEL_A}`);
      expect(emit).toHaveBeenCalledExactlyOnceWith('message:new', event);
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
        realtime.publish('channel:x', 'message:new', event);
      }).not.toThrow();

      const to = vi.fn(() => ({
        emit: () => {
          throw new Error('adapter down');
        },
      }));
      realtime.bindServer({ to } as unknown as Server);
      expect(() => {
        realtime.publish('channel:x', 'message:new', event);
      }).not.toThrow();
    } finally {
      await moduleRef.close();
    }
  });
});
