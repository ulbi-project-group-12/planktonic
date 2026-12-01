import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Server } from 'socket.io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../core/config/env.js';
import { ROOM_CHANGE_TIMEOUT_MS, RealtimeService } from './realtime.service.js';

const USER = '019a8f00-0000-7000-8000-0000000000BB';
const CHANNEL = '019a8f00-0000-7000-8000-0000000000AA';

interface Options {
  rooms: Set<string>;
  flags: { local?: boolean };
}

/** An adapter whose cluster-wide changes never finish, as while Redis is unreachable. */
function stuckRedis() {
  const never = () => new Promise<void>(() => undefined);
  const local = (opts: Options) => (opts.flags.local ? undefined : never());
  const adapter = {
    addSockets: vi.fn((opts: Options) => local(opts)),
    delSockets: vi.fn((opts: Options) => local(opts)),
    disconnectSockets: vi.fn((opts: Options) => local(opts)),
  };
  const service = new RealtimeService('test-api-1', {
    get: () => false,
  } as unknown as ConfigService<Env, true>);
  service.bindServer({ of: () => ({ adapter }) } as unknown as Server);
  return { service, adapter };
}

describe('RealtimeService room changes while Redis does not answer', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('gives up on a join after the timeout, with a warning, without rejecting', async () => {
    const { service, adapter } = stuckRedis();
    let settled = false;
    const join = service.joinUsersToChannel([USER], CHANNEL).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(ROOM_CHANGE_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await join;

    expect(adapter.addSockets).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ rooms: new Set([`user:${USER.toLowerCase()}`]) }),
      [`channel:${CHANNEL.toLowerCase()}`],
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('within 2000 ms'));
  });

  it.each([
    [
      'leave',
      (service: RealtimeService) => service.leaveUserFromChannels(USER, [CHANNEL]),
      'delSockets' as const,
    ],
    [
      'disconnect',
      (service: RealtimeService) => service.disconnectUser(USER),
      'disconnectSockets' as const,
    ],
  ])(
    'applies a %s on this replica at once and bounds the cluster-wide wait',
    async (_name, run, method) => {
      const { service, adapter } = stuckRedis();
      const pending = run(service);

      // The local pass needs no Redis: it ran before the wait started.
      await vi.advanceTimersByTimeAsync(0);
      expect(adapter[method].mock.calls.map(([opts]) => opts.flags.local ?? false)).toEqual([
        true,
        false,
      ]);

      await vi.advanceTimersByTimeAsync(ROOM_CHANGE_TIMEOUT_MS);
      await expect(pending).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledOnce();
    },
  );
});
