import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  base64UrlToBytes,
  pushSupport,
  subscribeBrowser,
  unsubscribeBrowser,
} from './browser-push';

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';

const KEY = 'AQID'; // bytes 1, 2, 3
const OTHER_KEY = 'BAUG'; // bytes 4, 5, 6

function fakeSubscription(key: Uint8Array) {
  return {
    endpoint: 'https://push.example/abc',
    options: { applicationServerKey: key.buffer },
    toJSON: () => ({ endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: vi.fn().mockResolvedValue(true),
  };
}

function stubWorker(existing: ReturnType<typeof fakeSubscription> | null) {
  const created = fakeSubscription(base64UrlToBytes(KEY));
  const pushManager = {
    getSubscription: vi.fn().mockResolvedValue(existing),
    subscribe: vi.fn().mockResolvedValue(created),
  };
  const registration = { pushManager, active: { scriptURL: 'https://app.example/sw.js' } };
  Object.defineProperty(navigator, 'serviceWorker', {
    value: {
      getRegistration: vi.fn().mockResolvedValue(registration),
      ready: Promise.resolve(registration),
    },
    configurable: true,
  });
  return pushManager;
}

afterEach(() => {
  vi.restoreAllMocks();
  delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  delete (window as { PushManager?: unknown }).PushManager;
  delete (window as { Notification?: unknown }).Notification;
});

describe('pushSupport', () => {
  it('sends an iPhone browser tab to installation first', () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(IPHONE);
    expect(pushSupport()).toBe('install');
  });

  it('needs the service worker, Push API and notifications', () => {
    expect(pushSupport()).toBe('unsupported');
    stubWorker(null);
    Object.assign(window, { PushManager: vi.fn(), Notification: vi.fn() });
    expect(pushSupport()).toBe('supported');
  });
});

describe('base64UrlToBytes', () => {
  it('decodes base64url without padding', () => {
    expect([...base64UrlToBytes('-_8')]).toEqual([251, 255]);
    expect([...base64UrlToBytes(KEY)]).toEqual([1, 2, 3]);
  });
});

describe('subscribeBrowser', () => {
  it('subscribes visibly with the server key and returns endpoint and keys', async () => {
    const pushManager = stubWorker(null);
    await expect(subscribeBrowser(KEY)).resolves.toEqual({
      endpoint: 'https://push.example/abc',
      keys: { p256dh: 'p', auth: 'a' },
    });
    expect(pushManager.subscribe).toHaveBeenCalledExactlyOnceWith({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToBytes(KEY),
    });
  });

  it('reuses a subscription made with the same key', async () => {
    const existing = fakeSubscription(base64UrlToBytes(KEY));
    const pushManager = stubWorker(existing);
    await subscribeBrowser(KEY);
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    expect(existing.unsubscribe).not.toHaveBeenCalled();
  });

  it('replaces a subscription made with another server key', async () => {
    const existing = fakeSubscription(base64UrlToBytes(OTHER_KEY));
    const pushManager = stubWorker(existing);
    await subscribeBrowser(KEY);
    expect(existing.unsubscribe).toHaveBeenCalled();
    expect(pushManager.subscribe).toHaveBeenCalled();
  });
});

describe('unsubscribeBrowser', () => {
  it('returns the endpoint it dropped, or nothing without a subscription', async () => {
    const existing = fakeSubscription(base64UrlToBytes(KEY));
    stubWorker(existing);
    await expect(unsubscribeBrowser()).resolves.toBe('https://push.example/abc');
    expect(existing.unsubscribe).toHaveBeenCalled();

    stubWorker(null);
    await expect(unsubscribeBrowser()).resolves.toBeUndefined();
  });
  it('asks whether it may drop the subscription after reading it, not before', async () => {
    const existing = fakeSubscription(base64UrlToBytes(KEY));
    const pushManager = stubWorker(existing);
    let read: () => void = () => undefined;
    pushManager.getSubscription.mockReturnValue(
      new Promise((resolve) => {
        read = () => {
          resolve(existing);
        };
      }),
    );
    let taken = false;
    const dropped = unsubscribeBrowser(() => !taken);
    // Somebody takes the subscription over while the browser is still reading it.
    taken = true;
    read();

    await expect(dropped).resolves.toBeUndefined();
    expect(existing.unsubscribe).not.toHaveBeenCalled();
  });
});
