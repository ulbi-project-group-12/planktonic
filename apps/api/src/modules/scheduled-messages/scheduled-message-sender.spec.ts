import { describe, expect, it, vi } from 'vitest';
import { apiError } from '../../core/errors/api-error.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import type { MessageRow, MessagesRepository } from '../messages/messages.repository.js';
import type { MessagesService } from '../messages/messages.service.js';
import { ScheduledMessageSender } from './scheduled-message-sender.js';
import {
  type ScheduledMessageRow,
  type ScheduledMessagesRepository,
  SendSupersededError,
} from './scheduled-messages.repository.js';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const AUTHOR = '00000000-0000-7000-8000-000000000002';
const KEY = '019a8f00-0000-7000-8000-000000000004';
const SEND_AT = new Date('2026-12-11T09:00:00.000Z');

const scheduled: ScheduledMessageRow = {
  id: '019a8f00-0000-7000-8000-0000000000aa',
  channelId: CHANNEL,
  authorId: AUTHOR,
  clientMsgId: KEY,
  body: 'good morning',
  sendAt: SEND_AT,
  status: 'SENDING',
  failureCode: null,
  messageId: null,
  version: 2,
  createdAt: new Date('2026-12-10T18:00:00.000Z'),
};

const stored: MessageRow = {
  id: '00000000-0000-7000-8000-000000000003',
  seq: 7n,
  channelId: CHANNEL,
  authorId: AUTHOR,
  clientMsgId: KEY,
  body: 'good morning',
  createdAt: SEND_AT,
  editedAt: null,
  version: 1,
  deletedAt: null,
  deletedById: null,
  forwardedFromId: null,
  forwardedChannelId: null,
  forwardedBody: null,
  forwardedCreatedAt: null,
  parentId: null,
  threadSeq: null,
  replyCount: 0,
  lastReplyAt: null,
  kind: 'USER',
};

function setup(create: MessagesService['create'], earlier: MessageRow | null = null) {
  const messages = { create: vi.fn(create) };
  const findByKey = vi.fn().mockResolvedValue(earlier);
  const repository = {
    markSent: vi.fn().mockResolvedValue(true),
    markFailed: vi.fn().mockResolvedValue(true),
    markSentIn: vi.fn(),
    findSent: vi.fn().mockResolvedValue(null),
    isFailed: vi.fn().mockResolvedValue(false),
  };
  const publish = vi.fn();
  const sender = new ScheduledMessageSender(
    messages as unknown as MessagesService,
    { findByKey } as unknown as MessagesRepository,
    repository as unknown as ScheduledMessagesRepository,
    { publish } as unknown as RealtimePublisher,
  );
  return { sender, messages, repository, publish };
}

const onTime = { now: new Date(SEND_AT.getTime() + 1_000), enforceLateness: true };

describe('ScheduledMessageSender', () => {
  it('sends through MessagesService with the scheduled clientMsgId and marks it sent', async () => {
    const message = { id: stored.id } as never;
    const { sender, messages, repository, publish } = setup(() =>
      Promise.resolve({ message, created: true }),
    );

    await expect(sender.send(scheduled, onTime)).resolves.toEqual({ outcome: 'sent', message });

    expect(messages.create).toHaveBeenCalledWith(
      CHANNEL,
      AUTHOR,
      KEY,
      'good morning',
      undefined,
      [],
      expect.any(Function),
    );
    // Marked sent by the transaction that inserts the message.
    const tx = {} as never;
    await messages.create.mock.calls[0]![6]!(tx);
    expect(repository.markSentIn).toHaveBeenCalledWith(tx, scheduled);
    // Nothing is left to do after the commit that could fail.
    expect(repository.markSent).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledWith(`user:${AUTHOR}`, 'scheduled-messages:changed', {
      channelId: CHANNEL,
    });
  });

  it('finds the message an earlier run already sent and does not send again', async () => {
    const { sender, messages, repository } = setup(
      () => Promise.reject(new Error('unused')),
      stored,
    );

    const result = await sender.send(scheduled, onTime);

    expect(result).toMatchObject({ outcome: 'sent', message: { id: stored.id, seq: '7' } });
    expect(messages.create).not.toHaveBeenCalled();
    expect(repository.markSent).toHaveBeenCalledWith(scheduled.id, 2, stored.id);
  });

  it.each([
    ['in another channel', { channelId: '00000000-0000-7000-8000-0000000000ff' }],
    ['as a thread reply', { parentId: '00000000-0000-7000-8000-0000000000ee', threadSeq: 1 }],
  ])('does not take a message with the same key %s for this one', async (_where, change) => {
    const elsewhere = { ...stored, ...change };
    const { sender, messages, repository } = setup(
      () => Promise.reject(apiError(409, 'message.client_msg_id_reused')),
      elsewhere,
    );

    await expect(sender.send(scheduled, onTime)).resolves.toEqual({
      outcome: 'failed',
      status: 409,
      code: 'message.client_msg_id_reused',
    });
    expect(messages.create).toHaveBeenCalledOnce();
    expect(repository.markSent).not.toHaveBeenCalled();
    expect(repository.markFailed).toHaveBeenCalledWith(
      scheduled.id,
      2,
      'message.client_msg_id_reused',
    );
  });

  it.each([
    [403, 'message.send_forbidden'],
    [404, 'channel.not_found'],
  ] as const)(
    'fails it for good with the refusal (%i %s) and tells the author',
    async (status, code) => {
      const { sender, repository, publish } = setup(() => Promise.reject(apiError(status, code)));

      await expect(sender.send(scheduled, onTime)).resolves.toEqual({
        outcome: 'failed',
        status,
        code,
      });
      expect(repository.markFailed).toHaveBeenCalledWith(scheduled.id, 2, code);
      expect(repository.markSent).not.toHaveBeenCalled();
      expect(publish).toHaveBeenCalledOnce();
    },
  );

  it('throws a transient error, so the job retries', async () => {
    const { sender, repository } = setup(() => Promise.reject(new Error('connection reset')));

    await expect(sender.send(scheduled, onTime)).rejects.toThrow('connection reset');
    expect(repository.markFailed).not.toHaveBeenCalled();
  });

  it('expires a message more than a day late instead of posting it', async () => {
    const { sender, messages, repository } = setup(() => Promise.reject(new Error('unused')));
    const late = { now: new Date(SEND_AT.getTime() + 25 * 60 * 60 * 1000), enforceLateness: true };

    await expect(sender.send(scheduled, late)).resolves.toMatchObject({
      outcome: 'failed',
      code: 'scheduled_message.expired',
    });
    expect(messages.create).not.toHaveBeenCalled();
    expect(repository.markFailed).toHaveBeenCalledWith(
      scheduled.id,
      2,
      'scheduled_message.expired',
    );
  });

  it('sends a late one when the author asks to send it now', async () => {
    const message = { id: stored.id } as never;
    const { sender } = setup(() => Promise.resolve({ message, created: true }));

    await expect(
      sender.send(scheduled, {
        now: new Date(SEND_AT.getTime() + 48 * 60 * 60 * 1000),
        enforceLateness: false,
      }),
    ).resolves.toMatchObject({ outcome: 'sent' });
  });

  it('gives up by failing it when nothing was sent', async () => {
    const { sender, repository, publish } = setup(() => Promise.reject(new Error('unused')));

    await sender.giveUp(scheduled);

    expect(repository.markFailed).toHaveBeenCalledWith(scheduled.id, 2, 'server.internal');
    expect(repository.markSent).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalled();
  });

  it('gives up by marking it sent when only recording the send failed', async () => {
    const { sender, repository } = setup(() => Promise.reject(new Error('unused')), stored);

    await sender.giveUp(scheduled);

    expect(repository.markSent).toHaveBeenCalledWith(scheduled.id, 2, stored.id);
    expect(repository.markFailed).not.toHaveBeenCalled();
  });

  it('ends without a word when another change took the message over (UL-590)', async () => {
    const { sender, repository, publish } = setup(() => Promise.reject(new SendSupersededError()));

    await expect(sender.send(scheduled, onTime)).resolves.toEqual({ outcome: 'stale' });
    expect(repository.markSent).not.toHaveBeenCalled();
    expect(repository.markFailed).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('does not report a refusal of a message another sender owns by now', async () => {
    const { sender, repository, publish } = setup(() =>
      Promise.reject(apiError(403, 'message.send_forbidden')),
    );
    repository.markFailed.mockResolvedValue(false);

    await expect(sender.send(scheduled, onTime)).resolves.toEqual({ outcome: 'stale' });
    expect(publish).not.toHaveBeenCalled();
  });

  // The message is stored already: found before the send, or by the insert that lost a race.
  describe.each([
    ['found before the send', stored],
    ['stored by a concurrent run', null],
  ])('a message %s', (_where, earlier) => {
    const message = { id: stored.id, body: stored.body, version: 1 } as never;
    const setupStored = () => setup(() => Promise.resolve({ message, created: false }), earlier);

    it('is this send when its own version is marked now', async () => {
      const { sender, repository, publish } = setupStored();

      await expect(sender.send(scheduled, onTime)).resolves.toMatchObject({
        outcome: 'sent',
        message: { id: stored.id },
      });
      expect(repository.markSent).toHaveBeenCalledWith(scheduled.id, 2, stored.id);
      expect(publish).toHaveBeenCalledOnce();
    });

    it('is this send when another run of the same version marked it', async () => {
      const { sender, repository, publish } = setupStored();
      repository.markSent.mockResolvedValue(false);
      repository.findSent.mockResolvedValue({ ...scheduled, messageId: stored.id });

      await expect(sender.send(scheduled, onTime)).resolves.toMatchObject({ outcome: 'sent' });
      expect(repository.findSent).toHaveBeenCalledWith(scheduled.id, 2);
      expect(publish).toHaveBeenCalledOnce();
    });

    it.each([
      ['another version sent it', null],
      ['its version sent another message', { ...scheduled, messageId: 'm-other' }],
    ])('is not this send when %s', async (_why, sent) => {
      const { sender, repository, publish } = setupStored();
      repository.markSent.mockResolvedValue(false);
      repository.findSent.mockResolvedValue(sent);

      await expect(sender.send(scheduled, onTime)).resolves.toEqual({ outcome: 'stale' });
      expect(repository.markFailed).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    });
  });

  // The key went out as an ordinary message with the text from before an edit.
  describe.each([
    ['found before the send', true],
    ['stored while it was sending', false],
  ])('a message with another text %s (UL-1051)', (_when, isEarlier) => {
    const other = { ...stored, body: 'good mornin' };
    const code = 'scheduled_message.already_sent';
    const setupOther = (change: Partial<MessageRow> = {}) => {
      const message = { ...other, ...change };
      return setup(
        () => Promise.resolve({ message: message as never, created: false }),
        isEarlier ? message : null,
      );
    };

    it('fails with the reason and is not marked sent', async () => {
      const { sender, repository, publish } = setupOther();
      await expect(sender.send(scheduled, onTime)).resolves.toEqual({
        outcome: 'failed',
        status: 409,
        code,
      });
      expect(repository.markSent).not.toHaveBeenCalled();
      expect(repository.markFailed).toHaveBeenCalledWith(scheduled.id, 2, code);
      expect(publish).toHaveBeenCalledOnce();
    });

    it('says the same when the insert of that message has failed it already', async () => {
      const { sender, repository, publish } = setupOther();
      repository.markFailed.mockResolvedValue(false);
      repository.isFailed.mockResolvedValue(true);
      await expect(sender.send(scheduled, onTime)).resolves.toMatchObject({
        outcome: 'failed',
        code,
      });
      expect(repository.isFailed).toHaveBeenCalledWith(scheduled.id, 2, code);
      expect(publish).not.toHaveBeenCalled();
    });

    it('is stale when a later version is there', async () => {
      const { sender, repository } = setupOther();
      repository.markFailed.mockResolvedValue(false);
      await expect(sender.send(scheduled, onTime)).resolves.toEqual({ outcome: 'stale' });
    });

    it('is this send if the message was only edited since: its version is marked', async () => {
      const { sender, repository } = setupOther({ version: 2 });
      repository.findSent.mockResolvedValue({ ...scheduled, messageId: stored.id });
      await expect(sender.send(scheduled, onTime)).resolves.toMatchObject({ outcome: 'sent' });
      expect(repository.markFailed).not.toHaveBeenCalled();
    });

    it('keeps the text when both were edited: nothing tells what went out', async () => {
      const { sender, repository } = setupOther({ version: 2 });
      await expect(sender.send(scheduled, onTime)).resolves.toMatchObject({
        outcome: 'failed',
        code,
      });
      expect(repository.markSent).not.toHaveBeenCalled();
    });

    it('takes the word of "send now" that its claim alone raised the version', async () => {
      const { sender, repository } = setupOther({ version: 2 });
      await expect(
        sender.send(scheduled, { enforceLateness: false, isUnchanged: true }),
      ).resolves.toMatchObject({ outcome: 'sent' });
      expect(repository.markFailed).not.toHaveBeenCalled();
    });

    it('counts as sent when nobody changed the scheduled text and the message was edited', async () => {
      const { sender, repository } = setupOther({ version: 2 });
      await expect(sender.send({ ...scheduled, version: 1 }, onTime)).resolves.toMatchObject({
        outcome: 'sent',
      });
      expect(repository.markSent).toHaveBeenCalledWith(scheduled.id, 1, stored.id);
    });
  });

  it('gives up with that reason when the channel has another text under the key (UL-1051)', async () => {
    const { sender, repository } = setup(() => Promise.reject(new Error('unused')), {
      ...stored,
      body: 'good mornin',
    });
    await sender.giveUp(scheduled);
    expect(repository.markSent).not.toHaveBeenCalled();
    expect(repository.markFailed).toHaveBeenCalledWith(
      scheduled.id,
      2,
      'scheduled_message.already_sent',
    );
  });

  it('gives up as sent when only its own claim raised the version (UL-1051)', async () => {
    const edited = { ...stored, body: 'good mornin', version: 2 };
    const { sender, repository } = setup(() => Promise.reject(new Error('unused')), edited);
    await sender.giveUp(scheduled, true);
    expect(repository.markSent).toHaveBeenCalledWith(scheduled.id, 2, stored.id);
    expect(repository.markFailed).not.toHaveBeenCalled();
  });

  it('tells nobody when it gives up on a message another sender owns by now', async () => {
    const { sender, repository, publish } = setup(() => Promise.reject(new Error('unused')));
    repository.markFailed.mockResolvedValue(false);

    await sender.giveUp(scheduled);

    expect(publish).not.toHaveBeenCalled();
  });

  // null: the commit whose answer was lost landed between the lookup by key and the mark.
  it.each([
    ['before', stored],
    ['while', null],
  ])('tells the author when the send was committed %s it gives up', async (_when, earlier) => {
    const { sender, repository, publish } = setup(
      () => Promise.reject(new Error('unused')),
      earlier,
    );
    repository.markSent.mockResolvedValue(false);
    repository.markFailed.mockResolvedValue(false);
    repository.findSent.mockResolvedValue({ ...scheduled, messageId: stored.id });

    await sender.giveUp(scheduled);

    expect(publish).toHaveBeenCalledOnce();
  });

  it('tells nobody when it gives up on a message another version sent', async () => {
    const { sender, repository, publish } = setup(
      () => Promise.reject(new Error('unused')),
      stored,
    );
    repository.markSent.mockResolvedValue(false);

    await sender.giveUp(scheduled);

    expect(publish).not.toHaveBeenCalled();
  });
});
