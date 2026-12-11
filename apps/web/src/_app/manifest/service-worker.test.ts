import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../../../public/sw.js'),
  'utf8',
);

type Listener = (event: unknown) => void;

/** Runs public/sw.js against a fake worker scope and returns its listeners and spies. */
function loadWorker({ windows = [] as { url: string }[] } = {}) {
  const listeners = new Map<string, Listener>();
  const showNotification = vi.fn().mockResolvedValue(undefined);
  const openWindow = vi.fn().mockResolvedValue(undefined);
  const clients = windows.map((client) => ({
    ...client,
    focus: vi.fn().mockResolvedValue(undefined),
    navigate: vi.fn().mockResolvedValue(undefined),
  }));
  const self = {
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    skipWaiting: vi.fn(),
    location: { origin: 'https://app.example' },
    registration: { scope: 'https://app.example/', showNotification },
    clients: {
      claim: vi.fn().mockResolvedValue(undefined),
      matchAll: vi.fn().mockResolvedValue(clients),
      openWindow,
    },
  };
  // The worker is a plain script run with `self` as its global scope.
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const run = new Function('self', source) as (scope: typeof self) => void;
  run(self);
  return { listeners, showNotification, openWindow, clients };
}

async function dispatch(listener: Listener | undefined, event: Record<string, unknown>) {
  let pending: Promise<unknown> = Promise.resolve();
  listener?.({ ...event, waitUntil: (promise: Promise<unknown>) => (pending = promise) });
  await pending;
}

const pushOf = (data: unknown) => ({
  data: { json: (): unknown => (typeof data === 'string' ? JSON.parse(data) : data) },
});

describe('the service worker', () => {
  it('has no fetch handler: no request goes through a cache', () => {
    expect(loadWorker().listeners.has('fetch')).toBe(false);
  });

  it('shows the api payload as a notification that remembers its page', async () => {
    const { listeners, showNotification } = loadWorker();
    await dispatch(
      listeners.get('push'),
      pushOf({ title: 'Ada mentioned you', body: 'Look at this', url: '/settings', tag: 't1' }),
    );
    expect(showNotification).toHaveBeenCalledExactlyOnceWith('Ada mentioned you', {
      body: 'Look at this',
      tag: 't1',
      icon: '/brand/app-icon-square-192.png',
      data: { url: 'https://app.example/settings' },
    });
  });

  it('still shows a notification for a payload it cannot read, and never a foreign URL', async () => {
    const { listeners, showNotification } = loadWorker();
    await dispatch(listeners.get('push'), { data: null });
    await dispatch(listeners.get('push'), pushOf({ title: 'T', url: 'https://evil.example/' }));
    expect(showNotification).toHaveBeenCalledTimes(2);
    expect(showNotification.mock.calls[0]?.[0]).toBe('app.example');
    expect(showNotification.mock.calls[1]?.[1]).toMatchObject({
      data: { url: 'https://app.example/' },
    });
  });

  it('focuses an open window of the app on click and navigates it', async () => {
    const { listeners, clients, openWindow } = loadWorker({
      windows: [{ url: 'https://app.example/workspaces' }],
    });
    const close = vi.fn();
    await dispatch(listeners.get('notificationclick'), {
      notification: { close, data: { url: '/settings/notifications' } },
    });
    expect(close).toHaveBeenCalled();
    expect(clients[0]?.focus).toHaveBeenCalled();
    expect(clients[0]?.navigate).toHaveBeenCalledWith('https://app.example/settings/notifications');
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('opens a new window when the open one cannot be navigated', async () => {
    const { listeners, clients, openWindow } = loadWorker({
      windows: [{ url: 'https://app.example/workspaces' }],
    });
    clients[0]?.navigate.mockRejectedValue(new TypeError('not controlled'));
    await dispatch(listeners.get('notificationclick'), {
      notification: { close: vi.fn(), data: { url: '/settings' } },
    });
    expect(openWindow).toHaveBeenCalledExactlyOnceWith('https://app.example/settings');
  });

  it('opens a new window when the app is not open', async () => {
    const { listeners, openWindow } = loadWorker();
    await dispatch(listeners.get('notificationclick'), {
      notification: { close: vi.fn(), data: { url: '//evil.example/x' } },
    });
    expect(openWindow).toHaveBeenCalledExactlyOnceWith('https://app.example/');
  });
});
