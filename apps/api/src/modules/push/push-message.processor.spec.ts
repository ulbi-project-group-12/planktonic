import type { Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { messagePayload, PUSH_MAX_AGE_MS, PushMessageProcessor } from './push-message.processor.js';
import { PUSH_BODY_MAX_LENGTH } from './push-provider.js';
import type { PushSuppression } from './push-suppression.js';
import type { PushMessageJob } from './push.producer.js';
import type { PushMessage, PushRepository } from './push.repository.js';
import type { PushSender } from './push.sender.js';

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

function setup(stored: PushMessage | null, suppressed: string[] = [], enabled = true) {
  const repository = {
    findMessage: vi.fn().mockResolvedValue(stored),
    findChannelRecipients: vi.fn().mockResolvedValue(['bob', 'eve']),
  };
  const sender = {
    enabled,
    sendToUsers: vi.fn().mockResolvedValue({ sent: 1, failed: 0, removed: 0 }),
  };
  const suppression: PushSuppression = {
    suppressed: vi.fn().mockResolvedValue(new Set(suppressed)),
  };
  const processor = new PushMessageProcessor(
    repository as unknown as PushRepository,
    sender as unknown as PushSender,
    suppression,
  );
  const job = { data: { messageId: 'message-1' } } as Job<PushMessageJob>;
  return { processor, repository, sender, suppression, job };
}

describe('PushMessageProcessor', () => {
  it('pushes a direct message to the other members, minus the suppressed ones', async () => {
    const { processor, repository, sender, suppression, job } = setup(message('DM'), ['eve']);

    await expect(processor.process(job)).resolves.toEqual({ sent: 1, failed: 0, removed: 0 });
    expect(repository.findChannelRecipients).toHaveBeenCalledWith('channel-1', 'ws-1', AUTHOR);
    expect(suppression.suppressed).toHaveBeenCalledWith('channel-1', 7n, ['bob', 'eve']);
    expect(sender.sendToUsers).toHaveBeenCalledWith(['bob'], messagePayload(message('DM')));
  });

  it('pushes a group conversation message the same way', async () => {
    const { processor, sender, job } = setup(message('GROUP'));

    await processor.process(job);
    expect(sender.sendToUsers).toHaveBeenCalledWith(['bob', 'eve'], expect.anything());
  });

  it('pushes nothing for a channel message until mentions exist', async () => {
    const { processor, repository, sender, job } = setup(message('PUBLIC'));

    await expect(processor.process(job)).resolves.toBeNull();
    expect(repository.findChannelRecipients).not.toHaveBeenCalled();
    expect(sender.sendToUsers).not.toHaveBeenCalled();
  });

  it.each([
    ['the message is gone or deleted', null],
    [
      'the channel is archived',
      message('DM', { channel: { ...message('DM').channel, archived: true } }),
    ],
  ])('pushes nothing when %s', async (_name, stored) => {
    const { processor, sender, job } = setup(stored);

    await expect(processor.process(job)).resolves.toBeNull();
    expect(sender.sendToUsers).not.toHaveBeenCalled();
  });

  it('drops a push the worker reaches too late (a backlog after an outage)', async () => {
    const stale = message('DM', { createdAt: new Date(Date.now() - PUSH_MAX_AGE_MS - 1000) });
    const { processor, sender, job } = setup(stale);

    await expect(processor.process(job)).resolves.toBeNull();
    expect(sender.sendToUsers).not.toHaveBeenCalled();
  });

  it('reads nothing when the server has no push keys', async () => {
    const { processor, repository, job } = setup(message('DM'), [], false);

    await expect(processor.process(job)).resolves.toBeNull();
    expect(repository.findMessage).not.toHaveBeenCalled();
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
