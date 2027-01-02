import type { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import {
  PUSH_DELAY_MS,
  PUSH_LATE_JOB,
  PUSH_MESSAGE_JOB,
  PUSH_ONLINE_DELAY_MS,
  type PushLateJob,
  type PushMessageJob,
  PushProducer,
} from './push.producer.js';

type Add = ReturnType<typeof vi.fn>;

const producerOf = ({ message, late = vi.fn() }: { message: Add; late?: Add }) =>
  new PushProducer(
    { add: message } as unknown as Queue<PushMessageJob>,
    { add: late } as unknown as Queue<PushLateJob>,
  );

describe('PushProducer', () => {
  it('queues one delayed job per message, keyed by the message id', async () => {
    const add = vi.fn().mockResolvedValue({});
    const producer = producerOf({ message: add });

    await producer.messageCreated('message-1');
    expect(add).toHaveBeenCalledExactlyOnceWith(
      PUSH_MESSAGE_JOB,
      { messageId: 'message-1' },
      { jobId: 'message-message-1', delay: PUSH_DELAY_MS },
    );
  });

  it('queues one later job per online recipient, with one attempt', async () => {
    const add = vi.fn().mockResolvedValue({});
    const first = vi.fn();
    const producer = producerOf({ message: first, late: add });

    await producer.recipientOnline('message-1', 'bob');
    expect(add).toHaveBeenCalledExactlyOnceWith(
      PUSH_LATE_JOB,
      { messageId: 'message-1', userId: 'bob' },
      { jobId: 'push-late-bob-message-1', delay: PUSH_ONLINE_DELAY_MS, attempts: 1 },
    );
    // An old worker reads the first queue, and would push a late job to every member.
    expect(first).not.toHaveBeenCalled();
  });

  it('never fails the send when Redis is down', async () => {
    const add = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const producer = producerOf({ message: add, late: add });

    await expect(producer.messageCreated('message-1')).resolves.toBeUndefined();
    await expect(producer.recipientOnline('message-1', 'bob')).resolves.toBeUndefined();
  });
});
