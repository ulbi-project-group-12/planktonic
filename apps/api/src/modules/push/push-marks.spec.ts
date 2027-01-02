import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../core/config/env.js';
import { PUSH_MARK_TTL_S, PushMarks, pushedKey } from './push-marks.js';

const multi = {
  hSet: vi.fn(),
  expire: vi.fn(),
  exec: vi.fn(),
};
const client = {
  on: vi.fn(),
  connect: vi.fn(),
  destroy: vi.fn(),
  multi: () => multi,
};
const createClient = vi.hoisted(() => vi.fn());
vi.mock('redis', () => ({ createClient }));

const AT = new Date(1_800_000_000_000);

function marks() {
  createClient.mockReturnValue(client);
  client.connect.mockResolvedValue(undefined);
  multi.exec.mockResolvedValue([]);
  return new PushMarks({ get: () => 'redis://127.0.0.1:1' } as unknown as ConfigService<Env, true>);
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('PushMarks', () => {
  it('keeps the time per person and channel for a week', async () => {
    await marks().pushed(['bob', 'eve'], 'channel-1', AT);

    expect(multi.hSet.mock.calls).toEqual([
      [pushedKey('bob'), 'channel-1', '1800000000000'],
      [pushedKey('eve'), 'channel-1', '1800000000000'],
    ]);
    expect(multi.expire.mock.calls).toEqual([
      [pushedKey('bob'), PUSH_MARK_TTL_S],
      [pushedKey('eve'), PUSH_MARK_TTL_S],
    ]);
    expect(multi.exec).toHaveBeenCalledOnce();
  });

  it('opens no connection when nobody was reached', async () => {
    await marks().pushed([], 'channel-1', AT);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('never fails the push, and tries a new connection the next time', async () => {
    const subject = marks();
    client.connect.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    await expect(subject.pushed(['bob'], 'channel-1', AT)).resolves.toBeUndefined();
    expect(client.destroy).toHaveBeenCalledOnce();
    await subject.pushed(['bob'], 'channel-1', AT);
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(multi.exec).toHaveBeenCalledOnce();
  });

  it('gives up on a Redis that does not answer', async () => {
    vi.useFakeTimers();
    const subject = marks();
    multi.exec.mockReturnValueOnce(new Promise(() => undefined));

    const done = subject.pushed(['bob'], 'channel-1', AT);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(done).resolves.toBeUndefined();
  });
});
