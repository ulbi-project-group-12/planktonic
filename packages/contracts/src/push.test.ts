import { describe, expect, it } from 'vitest';
import {
  isPushServiceUrl,
  PushPayloadSchema,
  PushSubscriptionRequestSchema,
  PushUnsubscribeRequestSchema,
} from './push.js';

const subscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/abc:def',
  keys: {
    p256dh:
      'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
    auth: 'tBHItJI5svbpez7KI4CCXg',
  },
};

describe('PushSubscriptionRequestSchema', () => {
  it('accepts what PushSubscription.toJSON() gives, without expirationTime', () => {
    expect(PushSubscriptionRequestSchema.parse(subscription)).toEqual(subscription);
  });

  it('refuses a plain-http endpoint and keys that are not base64url', () => {
    expect(
      PushSubscriptionRequestSchema.safeParse({
        ...subscription,
        endpoint: 'http://push.example/x',
      }).success,
    ).toBe(false);
    expect(
      PushSubscriptionRequestSchema.safeParse({
        ...subscription,
        keys: { ...subscription.keys, auth: 'tBHItJI5svbpez7KI4CCXg==' },
      }).success,
    ).toBe(false);
  });

  it('accepts only the browser vendors push services, so the api cannot be aimed elsewhere', () => {
    for (const url of [
      'https://fcm.googleapis.com/fcm/send/x',
      'https://web.push.apple.com/QGx',
      'https://updates.push.services.mozilla.com/wpush/v2/x',
      'https://wns2-db5p.notify.windows.com/w/?token=x',
    ]) {
      expect(isPushServiceUrl(url), url).toBe(true);
    }
    for (const url of [
      'https://169.254.169.254/latest',
      'https://localhost/x',
      'https://fcm.googleapis.com.evil.example/x',
      'https://evilpush.apple.com/x',
      'https://fcm.googleapis.com:8443/x',
      'https://user@fcm.googleapis.com/x',
      'http://fcm.googleapis.com/x',
      'not a url',
    ]) {
      expect(isPushServiceUrl(url), url).toBe(false);
    }
    expect(
      PushSubscriptionRequestSchema.safeParse({ ...subscription, endpoint: 'https://10.0.0.1/x' })
        .success,
    ).toBe(false);
  });

  it('refuses keys of the wrong length', () => {
    expect(
      PushSubscriptionRequestSchema.safeParse({
        ...subscription,
        keys: { ...subscription.keys, p256dh: 'BNcRdre' },
      }).success,
    ).toBe(false);
  });

  it('refuses an endpoint over 2048 characters', () => {
    const endpoint = `https://push.example/${'a'.repeat(2048)}`;
    expect(PushUnsubscribeRequestSchema.safeParse({ endpoint }).success).toBe(false);
  });
});

describe('PushPayloadSchema', () => {
  it('takes a same-origin path to open, not an absolute URL', () => {
    expect(PushPayloadSchema.safeParse({ title: 'T', body: '', url: '/settings' }).success).toBe(
      true,
    );
    for (const url of ['https://evil.example', '//evil.example/x', '/\\evil.example']) {
      expect(PushPayloadSchema.safeParse({ title: 'T', body: '', url }).success, url).toBe(false);
    }
  });
});
