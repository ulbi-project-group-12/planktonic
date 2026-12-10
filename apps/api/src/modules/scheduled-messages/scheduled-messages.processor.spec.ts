import type { Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import type {
  ScheduledJobResult,
  ScheduledMessageQueue,
  SendScheduledJob,
} from './scheduled-message-queue.js';
import type { ScheduledMessageSender } from './scheduled-message-sender.js';
import { ScheduledMessagesProcessor } from './scheduled-messages.processor.js';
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
  const findDue = vi.fn().mockResolvedValue([row]);
  const send = vi.fn().mockResolvedValue({ outcome: 'sent', message: { id: 'm-1' } });
  const giveUp = vi.fn();
  const enqueue = vi.fn();
  const processor = new ScheduledMessagesProcessor(
    { claimForJob, findDue } as unknown as ScheduledMessagesRepository,
    { send, giveUp } as unknown as ScheduledMessageSender,
    { enqueue, scheduleSweep: vi.fn() } as unknown as ScheduledMessageQueue,
  );
  return { processor, claimForJob, send, giveUp, enqueue };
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

  it('does nothing on a second run of a job whose message is already sent', async () => {
    // The first run claimed and sent it; the row is SENT now, so the claim finds nothing.
    const { processor, send } = setup([row, null]);

    await processor.process(job('send'));
    await expect(processor.process(job('send'))).resolves.toEqual({ outcome: 'skipped' });
    expect(send).toHaveBeenCalledOnce();
  });

  it('retries a transient error and fails the message after the last attempt', async () => {
    const { processor, send, giveUp } = setup([row, row]);
    send.mockRejectedValue(new Error('connection reset'));

    await expect(processor.process(job('send', 0))).rejects.toThrow('connection reset');
    expect(giveUp).not.toHaveBeenCalled();
    await expect(processor.process(job('send', 4))).rejects.toThrow('connection reset');
    expect(giveUp).toHaveBeenCalledWith(row);
  });

  it('queues every due pending message on a sweep', async () => {
    const { processor, enqueue, claimForJob } = setup([]);

    await expect(processor.process(job('sweep'))).resolves.toEqual({
      outcome: 'swept',
      queued: 1,
    });
    expect(enqueue).toHaveBeenCalledWith(row);
    expect(claimForJob).not.toHaveBeenCalled();
  });
});
