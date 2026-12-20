import type { ConfigService } from '@nestjs/config';
import { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../../core/config/env.js';
import type { PushConfigService, VapidDetails } from './push-config.service.js';
import type { PushDelivery, PushSender } from './push-sender.js';
import type {
  PushSubscriptionsRepository,
  StoredPushSubscription,
} from './push-subscriptions.repository.js';
import { PushService } from './push.service.js';

const VAPID: VapidDetails = {
  subject: 'mailto:ops@example.com',
  publicKey: 'public-key',
  privateKey: 'private-key',
};

const subscriptionRequest = {
  endpoint: 'https://push.example/abc',
  keys: { p256dh: 'p256dh', auth: 'auth' },
};

function stored(id: string): StoredPushSubscription {
  return { id, endpoint: `https://push.example/${id}`, p256dh: 'p', auth: 'a' };
}

function setup({
  configured = true,
  subscriptions = [],
  deliveries = {},
}: {
  configured?: boolean;
  subscriptions?: StoredPushSubscription[];
  deliveries?: Record<string, PushDelivery>;
} = {}) {
  const vapid = configured ? VAPID : undefined;
  const env = { get: vi.fn().mockReturnValue('Product') } as unknown as ConfigService<Env, true>;
  const pushConfig = {
    vapid: () => vapid,
    publicKey: () => vapid?.publicKey ?? null,
  } as unknown as PushConfigService;
  const repository = {
    upsert: vi.fn().mockResolvedValue(true),
    deleteOwn: vi.fn().mockResolvedValue(undefined),
    listForUser: vi.fn().mockResolvedValue(subscriptions),
    deleteByIds: vi.fn((ids: string[]) => Promise.resolve(ids.length)),
  };
  const deliver = vi.fn<PushSender['deliver']>((subscription) =>
    Promise.resolve(deliveries[subscription.id] ?? 'sent'),
  );
  const sender = { deliver } as unknown as PushSender;
  const service = new PushService(
    env,
    pushConfig,
    repository as unknown as PushSubscriptionsRepository,
    sender,
  );
  return { service, repository, deliver };
}

async function statusOf(promise: Promise<unknown>): Promise<number> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpException) return error.getStatus();
    throw error;
  }
  throw new Error('expected a rejection');
}

describe('PushService', () => {
  it('hands out the VAPID public key, or null while web push is off', () => {
    expect(setup().service.getConfig()).toEqual({ publicKey: 'public-key' });
    expect(setup({ configured: false }).service.getConfig()).toEqual({ publicKey: null });
  });

  it('saves the browser subscription with a trimmed user agent', async () => {
    const { service, repository } = setup();
    await service.subscribe('user-1', 'session-1', subscriptionRequest, 'x'.repeat(600));
    expect(repository.upsert).toHaveBeenCalledExactlyOnceWith(
      'user-1',
      'session-1',
      subscriptionRequest,
      'x'.repeat(512),
    );
  });

  it('refuses to subscribe or test with 503 while web push is not configured', async () => {
    const { service, repository } = setup({ configured: false });
    expect(
      await statusOf(service.subscribe('user-1', 'session-1', subscriptionRequest, undefined)),
    ).toBe(503);
    expect(await statusOf(service.sendTest('user-1', 'en'))).toBe(503);
    expect(repository.upsert).not.toHaveBeenCalled();
  });

  it('answers 401 when the session ended before the subscription was saved', async () => {
    const { service, repository } = setup();
    repository.upsert.mockResolvedValue(false);
    expect(
      await statusOf(service.subscribe('user-1', 'session-1', subscriptionRequest, undefined)),
    ).toBe(401);
  });

  it('deletes only the user’s own subscription on unsubscribe', async () => {
    const { service, repository } = setup();
    await service.unsubscribe('user-1', 'https://push.example/abc');
    expect(repository.deleteOwn).toHaveBeenCalledExactlyOnceWith(
      'user-1',
      'https://push.example/abc',
    );
  });

  it('counts only the gone subscriptions that were really deleted', async () => {
    const { service, repository } = setup({
      subscriptions: [stored('old'), stored('older')],
      deliveries: { old: 'gone', older: 'gone' },
    });
    repository.deleteByIds.mockResolvedValueOnce(1);

    await expect(service.sendTest('user-1', 'ru')).resolves.toEqual({ sent: 0, removed: 1 });
    expect(repository.deleteByIds).toHaveBeenCalledExactlyOnceWith(['old', 'older']);
  });

  it('sends the test to every browser of the user and drops the gone ones', async () => {
    const { service, repository, deliver } = setup({
      subscriptions: [stored('phone'), stored('laptop'), stored('old'), stored('busy')],
      deliveries: { old: 'gone', busy: 'failed' },
    });

    await expect(service.sendTest('user-1', 'ru')).resolves.toEqual({ sent: 2, removed: 1 });
    expect(repository.deleteByIds).toHaveBeenCalledExactlyOnceWith(['old']);
    expect(deliver).toHaveBeenCalledTimes(4);
    expect(deliver.mock.calls[0]?.[1]).toEqual({
      title: 'Product: тестовое уведомление',
      body: 'Push-уведомления на этом устройстве работают.',
      url: '/settings/notifications',
      tag: 'push-test',
    });
    expect(deliver.mock.calls[0]?.[3]).toEqual({ ttl: 600, urgency: 'high' });
  });
});
