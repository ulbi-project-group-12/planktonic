import { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { UserRateLimits } from '../../core/rate-limit/user-rate-limits.js';
import type { ScheduledMessageQueue } from './scheduled-message-queue.js';
import type { ScheduledMessageSender } from './scheduled-message-sender.js';
import type {
  ScheduledMessageRow,
  ScheduledMessagesRepository,
} from './scheduled-messages.repository.js';
import { ScheduledMessagesService } from './scheduled-messages.service.js';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const AUTHOR = '00000000-0000-7000-8000-000000000002';
const KEY = '019a8f00-0000-7000-8000-000000000004';
const NOW = new Date('2026-12-10T18:00:00.000Z');
const TOMORROW_9 = '2026-12-11T06:00:00.000Z';

const row: ScheduledMessageRow = {
  id: '019a8f00-0000-7000-8000-0000000000aa',
  channelId: CHANNEL,
  authorId: AUTHOR,
  clientMsgId: KEY,
  body: 'good morning',
  sendAt: new Date(TOMORROW_9),
  status: 'PENDING',
  failureCode: null,
  messageId: null,
  version: 1,
  createdAt: NOW,
};

function setup(
  repository: Partial<Record<keyof ScheduledMessagesRepository, unknown>>,
  canSend = true,
) {
  const queue = {
    enqueueOrLeaveToSweep: vi.fn(),
    discard: vi.fn(),
  };
  const sender = { notify: vi.fn(), send: vi.fn(), giveUp: vi.fn() };
  const access = {
    assertCanRead: vi.fn().mockResolvedValue({ id: CHANNEL, archivedAt: null }),
    can: vi.fn().mockResolvedValue(canSend),
  };
  const limits = { enforce: vi.fn().mockResolvedValue(undefined) };
  const service = new ScheduledMessagesService(
    {
      findByKey: vi.fn().mockResolvedValue(null),
      ...repository,
    } as unknown as ScheduledMessagesRepository,
    queue as unknown as ScheduledMessageQueue,
    sender as unknown as ScheduledMessageSender,
    access as unknown as AccessService,
    limits as unknown as UserRateLimits,
  );
  return { service, queue, sender, access, limits };
}

async function codeOf(promise: Promise<unknown>): Promise<[number, unknown]> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpException) {
      return [error.getStatus(), (error.getResponse() as { code: string }).code];
    }
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('ScheduledMessagesService.create', () => {
  const input = { clientMsgId: KEY, body: 'good morning', sendAt: TOMORROW_9 };

  it('counts a new one, and stores nothing when the limit refuses it (UL-920)', async () => {
    const create = vi.fn();
    const { service, limits } = setup({ create });
    limits.enforce.mockRejectedValue(new HttpException({ code: 'request.rate_limited' }, 429));
    await expect(codeOf(service.create(CHANNEL, AUTHOR, input, NOW))).resolves.toEqual([
      429,
      'request.rate_limited',
    ]);
    expect(limits.enforce).toHaveBeenCalledWith('schedule', AUTHOR);
    expect(create).not.toHaveBeenCalled();
  });

  it('does not count a retry of a stored one (UL-920)', async () => {
    const { service, limits } = setup({ findByKey: vi.fn().mockResolvedValue(row) });
    limits.enforce.mockRejectedValue(new HttpException({ code: 'request.rate_limited' }, 429));
    await expect(service.create(CHANNEL, AUTHOR, input, NOW)).resolves.toMatchObject({
      id: row.id,
    });
    expect(limits.enforce).not.toHaveBeenCalled();
  });

  it('answers a copy that stored it while this one was refused (UL-920)', async () => {
    const create = vi.fn();
    const findByKey = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(row);
    const { service, limits } = setup({ create, findByKey });
    limits.enforce.mockRejectedValue(new HttpException({ code: 'request.rate_limited' }, 429));

    await expect(service.create(CHANNEL, AUTHOR, input, NOW)).resolves.toMatchObject({
      id: row.id,
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('stores it, queues its first version and answers with it', async () => {
    const create = vi.fn().mockResolvedValue({ row, created: true });
    const { service, queue, sender } = setup({ create });

    await expect(service.create(CHANNEL, AUTHOR, input, NOW)).resolves.toMatchObject({
      id: row.id,
      status: 'pending',
      sendAt: TOMORROW_9,
      failureCode: null,
    });
    expect(create).toHaveBeenCalledWith({
      channelId: CHANNEL,
      authorId: AUTHOR,
      clientMsgId: KEY,
      body: 'good morning',
      sendAt: new Date(TOMORROW_9),
    });
    expect(queue.enqueueOrLeaveToSweep).toHaveBeenCalledWith(row);
    expect(sender.notify).toHaveBeenCalledWith(row);
  });

  it.each([
    [{ status: 'SENT' as const, messageId: 'm-1' }, 'sent', null],
    [
      { status: 'FAILED' as const, failureCode: 'scheduled_message.already_sent' },
      'failed',
      'scheduled_message.already_sent',
    ],
  ])(
    'queues nothing for one whose key is a message already (UL-1051)',
    async (settled, status, failureCode) => {
      const { service, queue, sender } = setup({
        create: vi.fn().mockResolvedValue({ row: { ...row, ...settled }, created: true }),
      });
      await expect(service.create(CHANNEL, AUTHOR, input, NOW)).resolves.toMatchObject({
        status,
        failureCode,
      });
      expect(queue.enqueueOrLeaveToSweep).not.toHaveBeenCalled();
      expect(sender.notify).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ['in the past', '2026-12-10T17:59:59.000Z'],
    ['now', NOW.toISOString()],
    ['more than a year ahead', '2027-12-11T18:00:00.000Z'],
  ])('refuses a send time %s', async (_, sendAt) => {
    const create = vi.fn();
    const { service } = setup({ create });

    expect(await codeOf(service.create(CHANNEL, AUTHOR, { ...input, sendAt }, NOW))).toEqual([
      400,
      'scheduled_message.send_at_invalid',
    ]);
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses at once a channel the author may not send to (archived, read-only)', async () => {
    const create = vi.fn();
    const { service } = setup({ create }, false);

    expect(await codeOf(service.create(CHANNEL, AUTHOR, input, NOW))).toEqual([
      403,
      'message.send_forbidden',
    ]);
    expect(create).not.toHaveBeenCalled();
  });

  it('answers a retry with the stored one, without a second notice', async () => {
    const { service, sender, queue } = setup({
      create: vi.fn().mockResolvedValue({ row, created: false }),
    });

    await expect(service.create(CHANNEL, AUTHOR, input, NOW)).resolves.toMatchObject({
      id: row.id,
    });
    expect(queue.enqueueOrLeaveToSweep).toHaveBeenCalledWith(row);
    expect(sender.notify).not.toHaveBeenCalled();
  });

  it('answers a retry with the stored one even once its time has passed', async () => {
    const create = vi.fn();
    const { service, queue } = setup({ create, findByKey: vi.fn().mockResolvedValue(row) });
    const later = new Date('2026-12-11T07:00:00.000Z');

    await expect(service.create(CHANNEL, AUTHOR, input, later)).resolves.toMatchObject({
      id: row.id,
      status: 'pending',
    });
    expect(create).not.toHaveBeenCalled();
    expect(queue.enqueueOrLeaveToSweep).toHaveBeenCalledWith(row);
  });

  it('tells a retry of one already sent that it is sent, and queues nothing', async () => {
    const sent = { ...row, status: 'SENT' as const, messageId: 'm-1' };
    const { service, queue } = setup({ findByKey: vi.fn().mockResolvedValue(sent) });

    await expect(service.create(CHANNEL, AUTHOR, input, NOW)).resolves.toMatchObject({
      status: 'sent',
    });
    expect(queue.enqueueOrLeaveToSweep).not.toHaveBeenCalled();
  });

  it('refuses a key the author already used in another channel', async () => {
    const elsewhere = { ...row, channelId: '00000000-0000-7000-8000-0000000000ff' };
    const { service } = setup({
      create: vi.fn().mockResolvedValue({ row: elsewhere, created: false }),
    });

    expect(await codeOf(service.create(CHANNEL, AUTHOR, input, NOW))).toEqual([
      409,
      'message.client_msg_id_reused',
    ]);
  });
});

describe('ScheduledMessagesService changes', () => {
  it('moves it: queues the new version and drops the old job', async () => {
    const moved = { ...row, version: 2, sendAt: new Date('2026-12-12T06:00:00.000Z') };
    const update = vi.fn().mockResolvedValue({ row: moved, previousVersion: 1 });
    const { service, queue } = setup({ update });

    await service.update(row.id, AUTHOR, { sendAt: '2026-12-12T06:00:00.000Z' }, NOW);

    expect(update).toHaveBeenCalledWith(row.id, AUTHOR, {
      sendAt: new Date('2026-12-12T06:00:00.000Z'),
    });
    expect(queue.discard).toHaveBeenCalledWith(row.id, 1);
    expect(queue.enqueueOrLeaveToSweep).toHaveBeenCalledWith(moved);
  });

  it('does not queue a failed one whose text alone changed', async () => {
    const failed = {
      ...row,
      version: 2,
      status: 'FAILED' as const,
      failureCode: 'message.send_forbidden',
    };
    const { service, queue } = setup({
      update: vi.fn().mockResolvedValue({ row: failed, previousVersion: 1 }),
    });

    await expect(service.update(row.id, AUTHOR, { body: 'later' }, NOW)).resolves.toMatchObject({
      status: 'failed',
      failureCode: 'message.send_forbidden',
    });
    expect(queue.enqueueOrLeaveToSweep).not.toHaveBeenCalled();
  });

  it.each([
    ['not_found', 404, 'scheduled_message.not_found'],
    ['sending', 409, 'scheduled_message.sending'],
  ] as const)('maps a refused change (%s) to %i', async (refusal, status, code) => {
    const { service } = setup({
      update: vi.fn().mockResolvedValue(refusal),
      delete: vi.fn().mockResolvedValue(refusal),
      claimForSendNow: vi.fn().mockResolvedValue(refusal),
    });

    expect(await codeOf(service.update(row.id, AUTHOR, { body: 'x' }, NOW))).toEqual([
      status,
      code,
    ]);
    expect(await codeOf(service.delete(row.id, AUTHOR))).toEqual([status, code]);
    expect(await codeOf(service.sendNow(row.id, AUTHOR))).toEqual([status, code]);
  });

  it('sends now through the sender and answers with the message', async () => {
    const claimed = { ...row, status: 'SENDING' as const, version: 2 };
    const claimForSendNow = vi.fn().mockResolvedValue({ row: claimed, previous: row });
    const { service, sender, queue } = setup({ claimForSendNow });
    sender.send.mockResolvedValue({ outcome: 'sent', message: { id: 'm-1' } });

    await expect(service.sendNow(row.id, AUTHOR, NOW)).resolves.toEqual({ id: 'm-1' });
    // Claimed as due now, so an abandoned send is taken back as due now.
    expect(claimForSendNow).toHaveBeenCalledWith(row.id, AUTHOR, NOW);
    expect(queue.discard).toHaveBeenCalledWith(row.id, 1);
    expect(sender.send).toHaveBeenCalledWith(claimed, {
      enforceLateness: false,
      isUnchanged: true,
    });
  });

  it('does not vouch for the text of one that was changed before "send now" (UL-1051)', async () => {
    const { service, sender } = setup({
      claimForSendNow: vi.fn().mockResolvedValue({
        row: { ...row, version: 3 },
        previous: { ...row, version: 2 },
      }),
    });
    sender.send.mockRejectedValue(new Error('connection reset'));
    await expect(service.sendNow(row.id, AUTHOR)).rejects.toThrow('connection reset');
    expect(sender.send).toHaveBeenCalledWith(expect.anything(), {
      enforceLateness: false,
      isUnchanged: false,
    });
    expect(sender.giveUp).toHaveBeenCalledWith(expect.anything(), false);
  });

  it('answers "send now" with the refusal when the author may no longer send there', async () => {
    const { service, sender } = setup({
      claimForSendNow: vi.fn().mockResolvedValue({ row, previous: row }),
    });
    sender.send.mockResolvedValue({
      outcome: 'failed',
      status: 403,
      code: 'message.send_forbidden',
    });

    expect(await codeOf(service.sendNow(row.id, AUTHOR))).toEqual([403, 'message.send_forbidden']);
  });

  it.each([
    ['sending', 409, 'scheduled_message.sending'],
    ['not_found', 404, 'scheduled_message.not_found'],
  ] as const)(
    'answers "send now" that lost its claim (%s) with %i',
    async (reason, status, code) => {
      const refusal = vi.fn().mockResolvedValue(reason);
      const { service, sender } = setup({
        claimForSendNow: vi.fn().mockResolvedValue({ row, previous: row }),
        refusal,
      });
      sender.send.mockResolvedValue({ outcome: 'stale' });

      expect(await codeOf(service.sendNow(row.id, AUTHOR))).toEqual([status, code]);
      expect(refusal).toHaveBeenCalledWith(row.id, AUTHOR);
      expect(sender.giveUp).not.toHaveBeenCalled();
    },
  );

  it('leaves it as it was, job included, when "send now" is over the send limit', async () => {
    const claimed = { ...row, status: 'SENDING' as const, version: 2 };
    const unclaimSendNow = vi.fn().mockResolvedValue(true);
    const { service, sender, queue } = setup({
      claimForSendNow: vi.fn().mockResolvedValue({ row: claimed, previous: row }),
      unclaimSendNow,
    });
    sender.send.mockRejectedValue(
      new HttpException({ code: 'request.too_many', retryAfterMs: 1_000 }, 429),
    );

    expect(await codeOf(service.sendNow(row.id, AUTHOR))).toEqual([429, 'request.too_many']);
    expect(unclaimSendNow).toHaveBeenCalledWith(claimed, row);
    // Other tabs may have seen it "sending": they are told it is back.
    expect(sender.notify).toHaveBeenCalledWith(claimed);
    expect(sender.giveUp).not.toHaveBeenCalled();
    expect(queue.discard).not.toHaveBeenCalled();
  });

  it('fails it on any other error of "send now", so it does not stay SENDING', async () => {
    const claimed = { ...row, status: 'SENDING' as const, version: 2 };
    const unclaimSendNow = vi.fn();
    const { service, sender, queue } = setup({
      claimForSendNow: vi.fn().mockResolvedValue({ row: claimed, previous: row }),
      unclaimSendNow,
    });
    sender.send.mockRejectedValue(new Error('connection reset'));

    await expect(service.sendNow(row.id, AUTHOR)).rejects.toThrow('connection reset');
    expect(sender.giveUp).toHaveBeenCalledWith(claimed, true);
    expect(unclaimSendNow).not.toHaveBeenCalled();
    expect(queue.discard).toHaveBeenCalledWith(row.id, 1);
  });

  it('deletes it and drops its job', async () => {
    const { service, queue, sender } = setup({ delete: vi.fn().mockResolvedValue(row) });

    await service.delete(row.id, AUTHOR);

    expect(queue.discard).toHaveBeenCalledWith(row.id, 1);
    expect(sender.notify).toHaveBeenCalledWith(row);
  });
});
