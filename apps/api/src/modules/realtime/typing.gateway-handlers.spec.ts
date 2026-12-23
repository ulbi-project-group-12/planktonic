import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { Server } from 'socket.io';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../../core/access/access.service.js';
import { INSTANCE_ID } from '../../core/instance/instance-id.provider.js';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import type { AppSocket } from './realtime.gateway.js';
import { RealtimeService } from './realtime.service.js';
import { TypingHandlers } from './typing.gateway-handlers.js';

const sentry = vi.hoisted(() => ({ captureException: vi.fn(), setTag: vi.fn() }));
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

const CHANNEL = '00000000-0000-7000-8000-00000000000a';
const USER = '00000000-0000-7000-8000-000000000002';
const SESSION = '00000000-0000-7000-8000-000000000005';
const OTHER_SESSION = '00000000-0000-7000-8000-000000000006';

interface Setup {
  canSend?: () => Promise<boolean>;
  readers?: () => Promise<string[]>;
}

/** The real handler and RealtimeService over a fake access layer and a recording server. */
async function typingWith({
  canSend = () => Promise.resolve(true),
  readers = () => Promise.resolve([SESSION, OTHER_SESSION]),
}: Setup = {}) {
  const can = vi.fn(canSend);
  const listReaderSessionIds = vi.fn(readers);
  const moduleRef = await Test.createTestingModule({
    providers: [
      TypingHandlers,
      RealtimeService,
      { provide: AccessService, useValue: { can, listReaderSessionIds } },
      { provide: INSTANCE_ID, useValue: 'test-api-1' },
      { provide: ConfigService, useValue: { get: () => undefined } },
      MetricsService,
    ],
  }).compile();
  const emit = vi.fn();
  const except = vi.fn(() => ({ volatile: { emit } }));
  const to = vi.fn(() => ({ except }));
  moduleRef.get(RealtimeService).bindServer({ to } as unknown as Server);
  const listeners = new Map<string, (payload: unknown) => void>();
  const socket = {
    id: 'socket-1',
    data: { userId: USER, sessionId: SESSION },
    on: vi.fn((event: string, listener: (payload: unknown) => void) => {
      listeners.set(event, listener);
    }),
  } as unknown as AppSocket;
  const handlers = moduleRef.get(TypingHandlers);
  return { moduleRef, handlers, socket, listeners, can, listReaderSessionIds, to, except, emit };
}

describe('TypingHandlers (UL-240)', () => {
  it('relays typing volatile to the channel readers except the sender', async () => {
    const t = await typingWith();
    try {
      await t.handlers.handle(t.socket, { channelId: CHANNEL });

      expect(t.can).toHaveBeenCalledExactlyOnceWith({ id: USER }, 'channel.message.send', {
        channelId: CHANNEL,
      });
      expect(t.listReaderSessionIds).toHaveBeenCalledExactlyOnceWith(CHANNEL);
      expect(t.to).toHaveBeenCalledExactlyOnceWith([
        `session:${SESSION}`,
        `session:${OTHER_SESSION}`,
      ]);
      expect(t.except).toHaveBeenCalledExactlyOnceWith(`user:${USER}`);
      expect(t.emit).toHaveBeenCalledExactlyOnceWith('typing', {
        channelId: CHANNEL,
        userId: USER,
      });
    } finally {
      await t.moduleRef.close();
    }
  });

  it('handles the event the socket receives once bound', async () => {
    const t = await typingWith();
    try {
      t.handlers.bind(t.socket);
      t.listeners.get('typing')?.({ channelId: CHANNEL });
      await vi.waitFor(() => {
        expect(t.emit).toHaveBeenCalledOnce();
      });
    } finally {
      await t.moduleRef.close();
    }
  });

  it.each([
    ['no payload', undefined],
    ['a payload without a channel', {}],
    ['a channel that is not a uuid', { channelId: 'general' }],
    ['a string', CHANNEL],
  ])('drops %s without asking anything', async (_name, payload) => {
    const t = await typingWith();
    try {
      await t.handlers.handle(t.socket, payload);
      expect(t.can).not.toHaveBeenCalled();
      expect(t.to).not.toHaveBeenCalled();
    } finally {
      await t.moduleRef.close();
    }
  });

  it('drops typing from a user who may not post in the channel', async () => {
    const t = await typingWith({ canSend: () => Promise.resolve(false) });
    try {
      await t.handlers.handle(t.socket, { channelId: CHANNEL });
      expect(t.listReaderSessionIds).not.toHaveBeenCalled();
      expect(t.to).not.toHaveBeenCalled();
    } finally {
      await t.moduleRef.close();
    }
  });

  it('drops typing from a session that is no longer live', async () => {
    const t = await typingWith({ readers: () => Promise.resolve([OTHER_SESSION]) });
    try {
      await t.handlers.handle(t.socket, { channelId: CHANNEL });
      expect(t.to).not.toHaveBeenCalled();
    } finally {
      await t.moduleRef.close();
    }
  });

  it.each([
    ['the access check', { canSend: () => Promise.reject(new Error('db down')) }],
    ['the reader read', { readers: () => Promise.reject(new Error('db down')) }],
  ])('logs and reports a failure of %s, without throwing or sending', async (_name, setup) => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const t = await typingWith(setup);
    try {
      await expect(t.handlers.handle(t.socket, { channelId: CHANNEL })).resolves.toBeUndefined();
      expect(t.to).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledOnce();
      expect(sentry.setTag).toHaveBeenCalledWith('stage', 'typing');
      expect(sentry.captureException).toHaveBeenCalledOnce();
    } finally {
      await t.moduleRef.close();
    }
  });
});
