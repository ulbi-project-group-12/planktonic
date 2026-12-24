import type { Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import type {
  ScheduledJobResult,
  ScheduledMessageQueue,
  SendScheduledJob,
} from './scheduled-message-queue.js';
import type { ScheduledMessageSender } from './scheduled-message-sender.js';
import { STALE_SENDING_MS, ScheduledMessagesProcessor } from './scheduled-messages.processor.js';
import type {
  ScheduledMessageRow,
  ScheduledMessagesRepository,
} from './scheduled-messages.repository.js';

const ID = '019a8f00-0000-7000-8000-0000000000aa';
const row = {
  id: ID,
  authorId: '00000000-0000-7000-8000-000000000002',
  channelId: '00000000-0000-7000-8000-000000000001',
  sendAt: new Date('2026-12-11T09:00:00.000Z'),
  version: 3,
} as ScheduledMessageRow;

function job(name: string, attemptsMade = 0) {
  return {
    name,
    data: { scheduledMessageId: ID, version: 3 },
    opts: { attempts: 5 },
    attemptsMade,
  } as unknown as Job<SendScheduledJob, ScheduledJobResult>;
}

function setup(claims: (ScheduledMessageRow | null)[]) {
  const claimForJob = vi.fn();
  for (const claim of claims) claimForJob.mockResolvedValueOnce(claim);
  const findById = vi.fn().mockResolvedValue(null);
  const findDue = vi.fn().mockResolvedValue([row]);
  const findStaleSending = vi.fn().mockResolvedValue([]);
  const releaseStale = vi.fn();
  const send = vi.fn().mockResolvedValue({ outcome: 'sent', message: { id: 'm-1' } });
  const giveUp = vi.fn();
  const notify = vi.fn();
  const enqueue = vi.fn();
  const requeue = vi.fn().mockResolvedValue(true);
  const processor = new ScheduledMessagesProcessor(
    {
      claimForJob,
      findById,
      findDue,
      findStaleSending,
      releaseStale,
    } as unknown as ScheduledMessagesRepository,
    { send, giveUp, notify } as unknown as ScheduledMessageSender,
    { enqueue, requeue, scheduleSweep: vi.fn() } as unknown as ScheduledMessageQueue,
  );
  return {
    processor,
    claimForJob,
    findById,
    findDue,
    findStaleSending,
    releaseStale,
    send,
    giveUp,
    notify,
    enqueue,
    requeue,
  };
}

describe('ScheduledMessagesProcessor', () => {
  it('sends the version the job was queued for', async () => {
    const { processor, claimForJob, send } = setup([row]);

    await expect(processor.process(job('send'))).resolves.toEqual({
      outcome: 'sent',
      messageId: 'm-1',
    });
    expect(claimForJob).toHaveBeenCalledWith(ID, 3);
    expect(send).toHaveBeenCalledWith(row, { enforceLateness: true });
  });

  it('sends nothing on a second run of a job whose message is already sent, but tells the author', async () => {
    // The first run may have died between the commit and the notice (UL-590).
    const { processor, send, findById, notify } = setup([row, null]);
    const sent = { ...row, status: 'SENT', messageId: 'm-1' };
    findById.mockResolvedValue(sent);

    await processor.process(job('send'));
    await expect(processor.process(job('send'))).resolves.toEqual({
      outcome: 'sent',
      messageId: 'm-1',
    });
    expect(send).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledExactlyOnceWith(sent);
  });

  it.each([
    ['deleted', null],
    ['edited', { ...row, status: 'PENDING', version: 4 }],
    ['sent by another version', { ...row, status: 'SENT', messageId: 'm-1', version: 4 }],
  ])('skips a stale job whose message was %s', async (_what, current) => {
    const { processor, send, findById, notify } = setup([null]);
    findById.mockResolvedValue(current);

    await expect(processor.process(job('send'))).resolves.toEqual({ outcome: 'skipped' });
    expect(send).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('skips, without a retry, a send that another change took over', async () => {
    const { processor, send, giveUp } = setup([row]);
    send.mockResolvedValue({ outcome: 'stale' });

    await expect(processor.process(job('send', 4))).resolves.toEqual({ outcome: 'skipped' });
    expect(giveUp).not.toHaveBeenCalled();
  });

  it('retries a transient error and fails the message after the last attempt', async () => {
    const { processor, send, giveUp } = setup([row, row]);
    send.mockRejectedValue(new Error('connection reset'));

    await expect(processor.process(job('send', 0))).rejects.toThrow('connection reset');
    expect(giveUp).not.toHaveBeenCalled();
    await expect(processor.process(job('send', 4))).rejects.toThrow('connection reset');
    expect(giveUp).toHaveBeenCalledWith(row);
  });

  it('queues every due pending message on a sweep, counting only those it re-queued', async () => {
    const { processor, findDue, requeue, claimForJob } = setup([]);
    const other = { ...row, id: '019a8f00-0000-7000-8000-0000000000bb' };
    findDue.mockResolvedValue([row, other]);
    // The first one's job is dead (failed after its attempts), the second one's is still waiting.
    requeue.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await expect(processor.process(job('sweep'))).resolves.toEqual({
      outcome: 'swept',
      queued: 1,
      released: 0,
    });
    expect(requeue).toHaveBeenCalledWith(row, expect.any(Number));
    expect(requeue).toHaveBeenCalledWith(other, expect.any(Number));
    expect(claimForJob).not.toHaveBeenCalled();
  });

  it('takes back a message left SENDING for over ten minutes and queues it at once', async () => {
    const { processor, findDue, findStaleSending, releaseStale, enqueue, notify } = setup([]);
    findDue.mockResolvedValue([]);
    const stuck = { ...row, status: 'SENDING', version: 4 } as ScheduledMessageRow;
    const released = { ...stuck, status: 'PENDING', version: 5 } as ScheduledMessageRow;
    findStaleSending.mockResolvedValue([stuck]);
    releaseStale.mockResolvedValue(released);

    const before = Date.now();
    await expect(processor.process(job('sweep'))).resolves.toEqual({
      outcome: 'swept',
      queued: 0,
      released: 1,
    });

    const [cutoff] = findStaleSending.mock.calls[0] as [Date, number];
    expect(before - cutoff.getTime()).toBeGreaterThanOrEqual(STALE_SENDING_MS - 1_000);
    expect(releaseStale).toHaveBeenCalledWith(ID, 4, cutoff);
    // The new version, due now: the job for version 4, if it ever runs, finds nothing to claim.
    const [queuedRow, now] = enqueue.mock.calls[0] as [ScheduledMessageRow, number];
    expect(queuedRow).toMatchObject({ id: ID, version: 5 });
    expect(queuedRow.sendAt.getTime()).toBe(now);
    expect(notify).toHaveBeenCalledWith(released);
  });

  it('leaves a stale message alone when it moved on before the release', async () => {
    const { processor, findDue, findStaleSending, releaseStale, enqueue, notify } = setup([]);
    findDue.mockResolvedValue([]);
    findStaleSending.mockResolvedValue([{ ...row, status: 'SENDING' }]);
    releaseStale.mockResolvedValue(null);

    await expect(processor.process(job('sweep'))).resolves.toMatchObject({ released: 0 });
    expect(enqueue).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});
