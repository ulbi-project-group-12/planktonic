import { Logger } from '@nestjs/common';
import type { NotificationLevel } from '@app/contracts';
import type { Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import type { PresenceConnection } from '../../core/realtime/presence/presence.connection.js';
import type { SettingsService } from '../../core/settings/settings.service.js';
import type { NotificationLevelRepository } from '../notifications/notification-level.repository.js';
import type { PushMarks } from './push-marks.js';
import {
  messagePayload,
  PUSH_MAX_AGE_MS,
  PushLateProcessor,
  PushMessageProcessor,
} from './push-message.processor.js';
import { PUSH_BODY_MAX_LENGTH } from './push-provider.js';
import {
  PUSH_ONLINE_DELAY_MS,
  type PushLateJob,
  type PushMessageJob,
  type PushProducer,
} from './push.producer.js';
import type { PushMessage, PushRepository } from './push.repository.js';
import type { PushPayload } from './push-provider.js';
import type { PushProviders } from './push-providers.js';
import { type PushReport, PushSender } from './push.sender.js';
import type { PushFacts } from './should-push.js';

const AUTHOR = 'author';

function message(type: PushMessage['channel']['type'], patch: Partial<PushMessage> = {}) {
  return {
    id: 'message-1',
    channelId: 'channel-1',
    seq: 7n,
    authorId: AUTHOR,
    authorName: 'Ada',
    bodyText: 'hello',
    createdAt: new Date(),
    channel: {
      type,
      name: type === 'DM' || type === 'GROUP' ? null : 'general',
      workspaceId: 'ws-1',
      archived: false,
    },
    ...patch,
  } satisfies PushMessage;
}

type Facts = Omit<PushFacts, 'level'> & { locale: 'en' | 'ru' };

const facts = (patch: Partial<Facts> = {}): Facts => ({
  isAuthor: false,
  archived: false,
  mentioned: false,
  read: false,
  dndUntil: null,
  tz: 'UTC',
  workHours: null,
  locale: 'en',
  ...patch,
});

const SENT = { sent: 1, failed: 0, removed: 0 };

/** Bob and Eve get the messages of the author. What a test changes is what the next read answers. */
function setup(stored: PushMessage | null = message('DM')) {
  const state = {
    message: stored,
    members: new Map([
      ['bob', facts()],
      ['eve', facts()],
    ]),
    levels: new Map<string, NotificationLevel>(),
    online: new Set<string>(),
    withoutDevice: new Set<string>(),
    /** `push.include_message_text`, and whether the settings can be read now. */
    includeText: true,
    settingsReadable: true,
  };
  const settings = {
    ensureFresh: vi.fn(() => Promise.resolve(state.settingsReadable)),
    get: vi.fn<(key: string) => boolean>(() => state.includeText),
  };
  const repository = {
    findMessage: vi.fn(() => Promise.resolve(state.message)),
    findChannelRecipients: vi.fn(() => Promise.resolve([...state.members.keys()])),
    findFacts: vi.fn((_message: PushMessage, userIds: string[]) =>
      Promise.resolve(new Map([...state.members].filter(([userId]) => userIds.includes(userId)))),
    ),
  };
  const store = {
    online: vi.fn((userIds: string[]) =>
      Promise.resolve(userIds.filter((userId) => state.online.has(userId))),
    ),
  };
  const presence = { run: vi.fn((ask: (s: typeof store) => unknown) => ask(store)) };
  const producer = { recipientOnline: vi.fn().mockResolvedValue(undefined) };
  const sender = {
    enabled: true,
    reachable: vi.fn((userIds: string[]) =>
      Promise.resolve(userIds.filter((userId) => !state.withoutDevice.has(userId))),
    ),
    sendToUsers: vi.fn<
      (
        userIds: string[],
        payload: PushPayload | ((userId: string) => PushPayload),
      ) => Promise<PushReport>
    >((userIds) => Promise.resolve({ ...SENT, reached: userIds })),
  };
  const marks = { pushed: vi.fn().mockResolvedValue(undefined) };
  const metrics = new MetricsService();
  const parts = [
    repository as unknown as PushRepository,
    { findMany: () => Promise.resolve(state.levels) } as unknown as NotificationLevelRepository,
    presence as unknown as PresenceConnection,
    producer as unknown as PushProducer,
    sender as unknown as PushSender,
    marks as unknown as PushMarks,
    metrics,
    settings as unknown as SettingsService,
  ] as const;
  const first = new PushMessageProcessor(...parts);
  const late = new PushLateProcessor(...parts);
  /** The first job, or the late one of `userId`. */
  const run = (userId?: string) =>
    userId === undefined
      ? first.process({ data: { messageId: 'message-1' } } as Job<PushMessageJob>)
      : late.process({ data: { messageId: 'message-1', userId } } as Job<PushLateJob>);
  /** Whom the devices of were sent something, over all runs. */
  const pushed = () => sender.sendToUsers.mock.calls.flatMap(([userIds]) => userIds);
  /** What each recipient was sent, one entry per send. */
  const sent = () =>
    sender.sendToUsers.mock.calls.flatMap(([userIds, payload]) =>
      userIds.map(
        (userId) => [userId, typeof payload === 'function' ? payload(userId) : payload] as const,
      ),
    );
  const mocks = { repository, presence, store, producer, sender, marks, settings };
  return { state, ...mocks, metrics, run, pushed, sent };
}

describe('PushMessageProcessor', () => {
  it.each(['DM', 'GROUP'] as const)('pushes a %s message to the other members', async (type) => {
    const { repository, sender, producer, run } = setup(message(type));

    await expect(run()).resolves.toEqual({ ...SENT, reached: ['bob', 'eve'] });
    expect(repository.findChannelRecipients).toHaveBeenCalledWith('channel-1', 'ws-1', AUTHOR);
    expect(sender.sendToUsers).toHaveBeenCalledExactlyOnceWith(
      ['bob', 'eve'],
      messagePayload(message(type)),
    );
    expect(producer.recipientOnline).not.toHaveBeenCalled();
  });

  it('pushes nothing for a message in a channel', async () => {
    const { repository, sender, run } = setup(message('PUBLIC'));

    await expect(run()).resolves.toBeNull();
    expect(repository.findChannelRecipients).not.toHaveBeenCalled();
    expect(sender.sendToUsers).not.toHaveBeenCalled();
  });

  it.each([
    ['the message is gone or deleted', null],
    [
      'the channel is archived',
      message('DM', { channel: { ...message('DM').channel, archived: true } }),
    ],
  ])('pushes nothing when %s, now or later', async (_name, stored) => {
    const { sender, run } = setup(stored);

    await expect(run()).resolves.toBeNull();
    await expect(run('bob')).resolves.toBeNull();
    expect(sender.sendToUsers).not.toHaveBeenCalled();
  });

  it('reads nothing when the server has no push keys', async () => {
    const { sender, repository, run } = setup();
    sender.enabled = false;

    await expect(run()).resolves.toBeNull();
    expect(repository.findMessage).not.toHaveBeenCalled();
  });

  it.each<[string, (s: ReturnType<typeof setup>['state']) => unknown]>([
    ['has read it', (s) => s.members.set('eve', facts({ read: true }))],
    [
      'is not to be disturbed',
      (s) => s.members.set('eve', facts({ dndUntil: new Date(Date.now() + 60_000) })),
    ],
    ['set the conversation to nothing', (s) => s.levels.set('eve', 'NONE')],
    ['wants mentions only', (s) => s.levels.set('eve', 'MENTIONS')],
  ])('leaves out a recipient who %s, online or not', async (_name, arrange) => {
    const { state, producer, run, pushed } = setup();
    arrange(state);

    await run();
    state.online.add('eve');
    await run();
    expect(pushed()).toEqual(['bob', 'bob']);
    expect(producer.recipientOnline).not.toHaveBeenCalled();
  });

  it('leaves out a recipient who lost access while presence was asked', async () => {
    const { state, store, run, pushed } = setup();
    store.online.mockImplementationOnce(() => {
      state.members.delete('eve');
      return Promise.resolve([]);
    });

    await run();
    expect(pushed()).toEqual(['bob']);
  });

  it('sends to the offline one at once and gives the online one a job of their own', async () => {
    const { state, producer, run, pushed } = setup(message('GROUP'));
    state.online.add('eve');

    await run();
    expect(pushed()).toEqual(['bob']);
    expect(producer.recipientOnline).toHaveBeenCalledExactlyOnceWith('message-1', 'eve');
  });

  it('pushes at once when presence cannot be read', async () => {
    const { presence, producer, run, pushed } = setup();
    presence.run.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    await run();
    expect(pushed()).toEqual(['bob', 'eve']);
    expect(producer.recipientOnline).not.toHaveBeenCalled();
  });

  it('queues the online ones even when the send to the others fails', async () => {
    const { state, producer, sender, run } = setup();
    state.online.add('eve');
    sender.sendToUsers.mockRejectedValueOnce(new Error('database gone'));

    await expect(run()).rejects.toThrow('database gone');
    expect(producer.recipientOnline).toHaveBeenCalledExactlyOnceWith('message-1', 'eve');
  });

  it.each([PushMessageProcessor, PushLateProcessor])(
    'runs a job once: a lost worker does not make %o push again',
    (processor) => {
      // What @nestjs/bullmq passes to the Worker.
      expect(Reflect.getMetadata('bullmq:worker_metadata', processor)).toMatchObject({
        maxStalledCount: 0,
      });
    },
  );

  it('spends nothing on a recipient without a device, online or not', async () => {
    const { state, repository, store, producer, metrics, run } = setup();
    state.withoutDevice.add('eve');
    state.online.add('eve');

    await run();
    expect(store.online).toHaveBeenCalledExactlyOnceWith(['bob']);
    expect(repository.findFacts).toHaveBeenCalledExactlyOnceWith(expect.anything(), ['bob']);
    expect(producer.recipientOnline).not.toHaveBeenCalled();
    // Also when the device went while the late job waited.
    await expect(run('eve')).resolves.toBeNull();
    const { values } = await metrics.pushDecisions.get();
    expect(values.map(({ labels, value }) => [labels.decision, value])).toEqual([['send', 1]]);
  });

  describe('the late job', () => {
    it('sends to its one recipient when the message is still unread, online or not', async () => {
      const { state, repository, producer, run, pushed } = setup();
      state.online.add('bob');

      await run('bob');
      expect(pushed()).toEqual(['bob']);
      expect(repository.findChannelRecipients).not.toHaveBeenCalled();
      // One later job per message, not one after another while they stay online.
      expect(producer.recipientOnline).not.toHaveBeenCalled();
    });

    it.each<[string, (s: ReturnType<typeof setup>['state']) => unknown]>([
      ['the message was read', (s) => s.members.set('bob', facts({ read: true }))],
      [
        '"do not disturb" began',
        (s) => s.members.set('bob', facts({ dndUntil: new Date(Date.now() + 60_000) })),
      ],
      ['the conversation was muted', (s) => s.levels.set('bob', 'NONE')],
      ['they were removed', (s) => s.members.delete('bob')],
      ['the channel was archived', (s) => s.members.set('bob', facts({ archived: true }))],
      ['the message was deleted', (s) => (s.message = null)],
    ])('sends nothing when %s meanwhile', async (_name, change) => {
      const { state, producer, run, pushed } = setup();
      state.members.delete('eve');
      state.online.add('bob');
      await run();
      expect(producer.recipientOnline).toHaveBeenCalledOnce();

      change(state);
      await run('bob');
      expect(pushed()).toEqual([]);
    });
  });

  describe('a backlog after an outage', () => {
    const aged = (ms: number) => message('DM', { createdAt: new Date(Date.now() - ms) });

    it('drops a push that comes too late', async () => {
      const { sender, run } = setup(aged(PUSH_MAX_AGE_MS + 1_000));

      await expect(run()).resolves.toBeNull();
      expect(sender.sendToUsers).not.toHaveBeenCalled();
    });

    it('does not count the wait of an online recipient as lateness', async () => {
      const first = setup(aged(PUSH_MAX_AGE_MS + PUSH_ONLINE_DELAY_MS - 1_000));
      await first.run('bob');
      expect(first.pushed()).toEqual(['bob']);

      const second = setup(aged(PUSH_MAX_AGE_MS + PUSH_ONLINE_DELAY_MS + 1_000));
      await expect(second.run('bob')).resolves.toBeNull();
      expect(second.pushed()).toEqual([]);
    });
  });

  it('marks only the people a device of whom took the push', async () => {
    const { sender, marks, run } = setup();
    sender.sendToUsers.mockResolvedValueOnce({ ...SENT, failed: 1, reached: ['bob'] });

    await run();
    expect(marks.pushed).toHaveBeenCalledExactlyOnceWith(['bob'], 'channel-1', expect.any(Date));
  });

  it('marks a push that went out although the dead tokens could not be removed', async () => {
    const { sender, marks, run } = setup();
    const device = (userId: string) => ({ id: userId, userId, platform: 'IOS', token: userId });
    const send = vi.fn((token: string) => Promise.resolve(token === 'bob' ? 'sent' : 'dead'));
    const real = new PushSender(
      {
        findDeliverableDevices: () => Promise.resolve([device('bob'), device('eve')]),
        deleteDead: () => Promise.reject(new Error('database gone')),
      } as unknown as PushRepository,
      { IOS: { platform: 'IOS', send, close: vi.fn() } } as unknown as PushProviders,
    );
    sender.sendToUsers.mockImplementation((userIds) =>
      real.sendToUsers(userIds, messagePayload(message('DM'))),
    );

    // The job succeeds: there is nothing for BullMQ to fail or to run again.
    await expect(run()).resolves.toMatchObject({ sent: 1, reached: ['bob'] });
    expect(marks.pushed).toHaveBeenCalledExactlyOnceWith(['bob'], 'channel-1', expect.any(Date));
    expect(send.mock.calls).toEqual([
      ['bob', expect.anything()],
      ['eve', expect.anything()],
    ]);
  });

  it('counts every decision, and never logs the text', async () => {
    const lines: unknown[] = [];
    const levels = ['debug', 'log', 'warn', 'error'] as const;
    const spies = levels.map((level) =>
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        lines.push(args);
      }),
    );
    const { state, presence, metrics, run } = setup(message('DM', { bodyText: 'a secret' }));
    state.members.set('ann', facts({ read: true }));
    state.online.add('eve');

    await run();
    presence.run.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await run();
    await run('bob');
    for (const spy of spies) spy.mockRestore();

    const { values } = await metrics.pushDecisions.get();
    expect(values.map(({ labels, value }) => [labels.decision, labels.reason, value])).toEqual([
      ['send', 'offline', 3],
      ['delay', 'online', 1],
      ['skip', 'read', 2],
      ['send', 'still_unread', 1],
    ]);
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.stringify(lines)).not.toContain('secret');
  });
});

describe('push.include_message_text (UL-1146)', () => {
  /** Everything in it was written by a person: text, a quote, a file's name, a mention. */
  const secret = '> quoted secret\nsecret report.pdf @';
  const written = (type: PushMessage['channel']['type'], name: string | null = null) =>
    message(type, {
      bodyText: secret,
      channel: { type, name, workspaceId: 'ws-1', archived: false },
    });
  const kinds = [
    ['a direct message', written('DM'), 'Ada'],
    ['a group without a name', written('GROUP'), 'Ada'],
    ['a group with a name', written('GROUP', 'release'), 'Ada'],
    ['a message with files only', message('DM', { bodyText: '' }), 'Ada'],
  ] as const;
  const textless = (stored: PushMessage, title: string, body: string) => ({
    title,
    body,
    threadId: stored.channelId,
    data: { type: 'message', workspaceId: 'ws-1', channelId: 'channel-1', messageId: 'message-1' },
  });

  describe.each(kinds)('%s', (_kind, stored, title) => {
    it.each([
      ['at once', undefined],
      ['from the late job', 'bob'],
    ] as const)('is pushed without the text when off, %s', async (_when, lateFor) => {
      const { state, settings, run, sent } = setup(stored);
      state.includeText = false;
      state.members.delete('eve');

      await run(lateFor);
      expect(sent()).toEqual([['bob', textless(stored, title, 'New message')]]);
      expect(settings.get).toHaveBeenCalledWith('push.include_message_text');
    });

    it.each([
      ['at once', undefined],
      ['from the late job', 'bob'],
    ] as const)('is pushed as before when on, %s', async (_when, lateFor) => {
      const { state, sender, run } = setup(stored);
      state.members.delete('eve');

      await run(lateFor);
      expect(sender.sendToUsers).toHaveBeenCalledExactlyOnceWith(['bob'], messagePayload(stored));
      expect(messagePayload(stored).body).toBe(stored.bodyText);
    });
  });

  it('writes to every recipient in their language', async () => {
    const { state, run, sent } = setup(written('GROUP'));
    state.includeText = false;
    state.members.set('eve', facts({ locale: 'ru' }));

    await run();
    expect(sent().map(([userId, { body }]) => [userId, body])).toEqual([
      ['bob', 'New message'],
      ['eve', 'Новое сообщение'],
    ]);
  });

  it('gives every device the payload in the language of its owner', async () => {
    const { state, sender, run } = setup(written('GROUP'));
    state.includeText = false;
    state.members.set('eve', facts({ locale: 'ru' }));
    const device = (userId: string) => ({ id: userId, userId, platform: 'IOS', token: userId });
    const send = vi.fn<(token: string, payload: PushPayload) => Promise<'sent'>>(() =>
      Promise.resolve('sent'),
    );
    const real = new PushSender(
      {
        findDeliverableDevices: () => Promise.resolve([device('bob'), device('eve')]),
        deleteDead: () => Promise.resolve(0),
      } as unknown as PushRepository,
      { IOS: { platform: 'IOS', send, close: vi.fn() } } as unknown as PushProviders,
    );
    sender.sendToUsers.mockImplementation((userIds, payload) => real.sendToUsers(userIds, payload));

    await run();
    expect(send.mock.calls.map(([token, { body }]) => [token, body])).toEqual([
      ['bob', 'New message'],
      ['eve', 'Новое сообщение'],
    ]);
    expect(JSON.stringify(send.mock.calls)).not.toContain('secret');
  });

  it.each([
    [true, false, 'New message'],
    [false, true, secret],
  ])(
    'follows a change from %s to %s made while the late job waited',
    async (before, after, body) => {
      const { state, run, sent } = setup(written('DM'));
      state.includeText = before;
      state.members.delete('eve');
      state.online.add('bob');
      await run();

      state.includeText = after;
      await run('bob');
      expect(sent().map(([, payload]) => payload.body)).toEqual([body]);
    },
  );

  it('follows a change on the very next push of the same worker', async () => {
    const { state, run, sent } = setup(written('DM'));
    state.members.delete('eve');

    await run();
    state.includeText = false;
    await run();
    state.includeText = true;
    await run();
    expect(sent().map(([, { body }]) => body)).toEqual([secret, 'New message', secret]);
  });

  it('leaves the text out when the setting cannot be read', async () => {
    const { state, run, sent } = setup(written('DM'));
    state.settingsReadable = false;

    await run();
    expect(sent().map(([, { body }]) => body)).toEqual(['New message', 'New message']);
    expect(JSON.stringify(sent())).not.toContain('secret');
  });

  it.each(['PUBLIC', 'PRIVATE'] as const)('pushes nothing for a %s channel', async (type) => {
    const { sent, run } = setup(written(type, 'general'));

    await run();
    expect(sent()).toEqual([]);
  });
});

describe('messagePayload', () => {
  it('titles a DM with the author and a channel with the author and channel name', () => {
    expect(messagePayload(message('DM')).title).toBe('Ada');
    expect(messagePayload(message('PUBLIC')).title).toBe('Ada · #general');
  });

  it('cuts a long body and carries the ids the app opens', () => {
    const payload = messagePayload(message('DM', { bodyText: 'x'.repeat(1000) }));

    expect(Array.from(payload.body)).toHaveLength(PUSH_BODY_MAX_LENGTH);
    expect(payload.body.endsWith('…')).toBe(true);
    expect(payload.threadId).toBe('channel-1');
    expect(payload.data).toEqual({
      type: 'message',
      workspaceId: 'ws-1',
      channelId: 'channel-1',
      messageId: 'message-1',
    });
  });
});
