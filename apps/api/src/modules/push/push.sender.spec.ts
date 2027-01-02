import { Logger } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { PushPayload, PushProvider } from './push-provider.js';
import type { PushProviders } from './push-providers.js';
import type { DeliverableDevice, PushRepository } from './push.repository.js';
import { PushSender } from './push.sender.js';

const payload: PushPayload = { title: 'Ada', body: 'hi', threadId: 'c', data: {} };

function provider(platform: 'IOS' | 'ANDROID', outcomes: Record<string, string>): PushProvider {
  return {
    platform,
    send: vi.fn((token: string) => Promise.resolve(outcomes[token] ?? 'sent')) as never,
    close: vi.fn().mockResolvedValue(undefined),
  };
}

function setup(devices: DeliverableDevice[], providers: PushProviders) {
  const repository = {
    findDeliverableDevices: vi.fn().mockResolvedValue(devices),
    deleteDead: vi.fn((dead: unknown[]) => Promise.resolve(dead.length)),
  };
  const sender = new PushSender(repository as unknown as PushRepository, providers);
  return { sender, repository };
}

const ios = (id: string, token: string): DeliverableDevice => ({
  id,
  userId: 'u1',
  platform: 'IOS',
  token,
});
const android = (id: string, token: string): DeliverableDevice => ({
  id,
  userId: 'u2',
  platform: 'ANDROID',
  token,
});

describe('PushSender', () => {
  it('sends to every device and deletes only the ones the service called dead', async () => {
    const apns = provider('IOS', { dead: 'dead', flaky: 'failed' });
    const fcm = provider('ANDROID', {});
    const { sender, repository } = setup(
      [ios('d1', 'ok'), ios('d2', 'dead'), ios('d3', 'flaky'), android('d4', 'fcm')],
      { IOS: apns, ANDROID: fcm },
    );

    await expect(sender.sendToUsers(['u1', 'u2'], payload)).resolves.toEqual({
      sent: 2,
      failed: 1,
      removed: 1,
      reached: ['u1', 'u2'],
    });
    expect(repository.findDeliverableDevices).toHaveBeenCalledWith(['u1', 'u2'], expect.any(Date));
    expect(repository.deleteDead).toHaveBeenCalledExactlyOnceWith([ios('d2', 'dead')]);
    expect(fcm.send).toHaveBeenCalledExactlyOnceWith('fcm', payload);
  });

  it('skips devices of a platform without keys and keeps their rows', async () => {
    const apns = provider('IOS', {});
    const { sender, repository } = setup([ios('d1', 'ok'), android('d2', 'fcm')], { IOS: apns });

    await expect(sender.sendToUsers(['u1', 'u2'], payload)).resolves.toEqual({
      sent: 1,
      failed: 0,
      removed: 0,
      reached: ['u1'],
    });
    expect(repository.deleteDead).toHaveBeenCalledWith([]);
  });

  it('reaches only the users of whom a device accepted it', async () => {
    const { sender } = setup([ios('d1', 'flaky'), android('d2', 'ok'), android('d3', 'dead')], {
      IOS: provider('IOS', { flaky: 'failed' }),
      ANDROID: provider('ANDROID', { dead: 'dead' }),
    });

    const { reached } = await sender.sendToUsers(['u1', 'u2'], payload);
    expect(reached).toEqual(['u2']);
  });

  it('still reports whom it reached when the clean-up fails, and cleans up at the next push', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { sender, repository } = setup([ios('d1', 'ok'), android('d2', 'gone-token')], {
      IOS: provider('IOS', {}),
      ANDROID: provider('ANDROID', { 'gone-token': 'dead' }),
    });
    repository.deleteDead.mockRejectedValueOnce(new Error('bad value gone-token'));

    await expect(sender.sendToUsers(['u1', 'u2'], payload)).resolves.toEqual({
      sent: 1,
      failed: 0,
      removed: 0,
      reached: ['u1'],
    });
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('gone-token');
    warn.mockRestore();
    await expect(sender.sendToUsers(['u1', 'u2'], payload)).resolves.toMatchObject({ removed: 1 });
  });

  it('can reach only who has a live device of a platform with keys', async () => {
    const { sender, repository } = setup([ios('d1', 'ok'), android('d2', 'fcm')], {
      IOS: provider('IOS', {}),
    });

    await expect(sender.reachable(['u3', 'u2', 'u1'])).resolves.toEqual(['u1']);
    expect(repository.findDeliverableDevices).toHaveBeenCalledWith(
      ['u3', 'u2', 'u1'],
      expect.any(Date),
    );
  });

  it('does nothing at all without any keys', async () => {
    const { sender, repository } = setup([ios('d1', 'ok')], {});

    expect(sender.enabled).toBe(false);
    await expect(sender.sendToUsers(['u1'], payload)).resolves.toEqual({
      sent: 0,
      failed: 0,
      removed: 0,
      reached: [],
    });
    expect(repository.findDeliverableDevices).not.toHaveBeenCalled();
  });

  it('closes the provider connections on shutdown', async () => {
    const apns = provider('IOS', {});
    const { sender } = setup([], { IOS: apns });

    await sender.onApplicationShutdown();
    expect(apns.close).toHaveBeenCalledOnce();
  });
});
