import type { PushPayload } from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import { PushSender, type SendNotification } from './push-sender.js';

const subscription = {
  id: 'sub-1',
  endpoint: 'https://push.example/abc',
  p256dh: 'p256dh-key',
  auth: 'auth-secret',
};
const payload: PushPayload = { title: 'Title', body: 'Body', url: '/settings' };
const vapid = { subject: 'mailto:ops@example.com', publicKey: 'pub', privateKey: 'priv' };

function senderWith(send: ReturnType<typeof vi.fn>) {
  return new PushSender(send as unknown as SendNotification);
}

describe('PushSender', () => {
  it('sends the JSON payload, signed with the VAPID details and the TTL', async () => {
    const send = vi.fn().mockResolvedValue({ statusCode: 201 });

    await expect(
      senderWith(send).deliver(subscription, payload, vapid, { ttl: 600, urgency: 'high' }),
    ).resolves.toBe('sent');
    expect(send).toHaveBeenCalledExactlyOnceWith(
      { endpoint: subscription.endpoint, keys: { p256dh: 'p256dh-key', auth: 'auth-secret' } },
      JSON.stringify(payload),
      { vapidDetails: vapid, TTL: 600, timeout: 10_000, urgency: 'high' },
    );
  });

  it.each([404, 410])(
    'reports a subscription the push service answers %i to as gone',
    async (status) => {
      const send = vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('gone'), { statusCode: status }));
      await expect(
        senderWith(send).deliver(subscription, payload, vapid, { ttl: 60 }),
      ).resolves.toBe('gone');
    },
  );

  it('keeps a subscription after any other failure', async () => {
    const send = vi.fn().mockRejectedValue(Object.assign(new Error('busy'), { statusCode: 429 }));
    await expect(senderWith(send).deliver(subscription, payload, vapid, { ttl: 60 })).resolves.toBe(
      'failed',
    );
    const network = vi.fn().mockRejectedValue(new Error('ECONNRESET'));
    await expect(
      senderWith(network).deliver(subscription, payload, vapid, { ttl: 60 }),
    ).resolves.toBe('failed');
  });
});
