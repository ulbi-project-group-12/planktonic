import { PINS_PER_CHANNEL_MAX } from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { PinsRepository } from './pins.repository.js';

const CHANNEL = '019a8f00-0000-7000-8000-0000000000bb';
const MESSAGE = '019a8f00-0000-7000-8000-0000000000aa';
const USER = '00000000-0000-7000-8000-000000000002';

/** A channel with `held` pins; `pinned` says whether the message is one of them. */
function setup(held: number, pinned: boolean) {
  const createMany = vi.fn().mockResolvedValue({ count: pinned ? 0 : 1 });
  const tx = {
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn().mockResolvedValue([{ id: MESSAGE }]),
    pin: {
      createMany,
      // Of one message, or of the whole channel.
      count: vi.fn(({ where }: { where: { messageId?: string } }) =>
        Promise.resolve(where.messageId === undefined ? held : pinned ? 1 : 0),
      ),
      findUniqueOrThrow: vi.fn().mockResolvedValue({}),
    },
    pullRequestMessage: { findUnique: vi.fn().mockResolvedValue(null) },
  };
  const repository = new PinsRepository({
    $transaction: (run: (client: unknown) => unknown) => run(tx),
  } as unknown as PrismaService);
  return {
    pin: () => repository.pin(CHANNEL, MESSAGE, USER),
    createMany,
    lock: tx.$executeRaw,
    count: tx.pin.count,
  };
}

describe('PinsRepository.pin at the most pins of a channel (UL-920)', () => {
  it('takes the last place, counted under the lock', async () => {
    const { pin, lock, count } = setup(PINS_PER_CHANNEL_MAX - 1, false);
    await expect(pin()).resolves.toMatchObject({ created: true });
    expect(lock).toHaveBeenCalledBefore(count);
  });

  it('refuses one more and writes nothing', async () => {
    const { pin, createMany } = setup(PINS_PER_CHANNEL_MAX, false);
    await expect(pin()).resolves.toBe('limit');
    expect(createMany).not.toHaveBeenCalled();
  });

  it('answers a repeated pin of a pinned message without counting the channel', async () => {
    const { pin, count } = setup(PINS_PER_CHANNEL_MAX + 20, true);
    await expect(pin()).resolves.toMatchObject({ created: false });
    expect(count).toHaveBeenCalledExactlyOnceWith({
      where: { channelId: CHANNEL, messageId: MESSAGE },
    });
  });
});
