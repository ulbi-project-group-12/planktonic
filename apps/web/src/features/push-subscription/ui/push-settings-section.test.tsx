import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { Toaster } from '@/shared/ui/toast';
import { PushSettingsSection } from './push-settings-section';

const browser = vi.hoisted(
  (): { support: 'supported' | 'install' | 'unsupported'; subscribed: boolean } => ({
    support: 'supported',
    subscribed: false,
  }),
);

vi.mock('../model/browser-push', () => ({
  pushSupport: () => browser.support,
  currentBrowserSubscription: () => Promise.resolve(browser.subscribed ? {} : null),
  subscribeBrowser: vi.fn(() => {
    browser.subscribed = true;
    return Promise.resolve({
      endpoint: 'https://push.example/abc',
      keys: { p256dh: 'p', auth: 'a' },
    });
  }),
  unsubscribeBrowser: vi.fn(() => {
    browser.subscribed = false;
    return Promise.resolve('https://push.example/abc');
  }),
}));

const requestPermission = vi.fn<() => Promise<NotificationPermission>>();
const calls: { method: string; path: string; body: unknown }[] = [];

function renderSection(locale: 'en' | 'ru' = 'en') {
  return renderWithApi(
    <>
      <PushSettingsSection />
      <Toaster />
    </>,
    { locale },
  );
}

beforeEach(() => {
  browser.support = 'supported';
  browser.subscribed = false;
  calls.length = 0;
  requestPermission.mockReset().mockResolvedValue('granted');
  Object.defineProperty(window, 'Notification', {
    value: { permission: 'default', requestPermission },
    configurable: true,
  });
  const record = async ({ request }: { request: Request }) => {
    calls.push({
      method: request.method,
      path: new URL(request.url).pathname,
      body:
        request.method === 'GET'
          ? undefined
          : await request.text().then((text): unknown => (text ? JSON.parse(text) : undefined)),
    });
  };
  server.use(
    http.get('/api/push/config', () => HttpResponse.json({ publicKey: 'AQID' })),
    http.put('/api/push/subscriptions', async (info) => {
      await record(info);
      return new HttpResponse(null, { status: 204 });
    }),
    http.post('/api/push/unsubscribe', async (info) => {
      await record(info);
      return new HttpResponse(null, { status: 204 });
    }),
    http.post('/api/push/test', async (info) => {
      await record(info);
      return HttpResponse.json({ sent: 2, removed: 0 });
    }),
  );
});

afterEach(() => {
  delete (window as { Notification?: unknown }).Notification;
});

describe('PushSettingsSection', () => {
  it('turns push on from the click: permission first, then the subscription goes to the api', async () => {
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on' }));

    await screen.findByText('Push notifications are on for this device');
    expect(requestPermission).toHaveBeenCalledOnce();
    expect(calls).toEqual([
      {
        method: 'PUT',
        path: '/api/push/subscriptions',
        body: { endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } },
      },
    ]);
    expect(await screen.findByRole('button', { name: 'Turn off' })).toBeInTheDocument();
  });

  it('does not subscribe when the visitor refuses the permission', async () => {
    requestPermission.mockResolvedValue('denied');
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on' }));

    await screen.findByText('The browser did not allow notifications');
    expect(calls).toEqual([]);
  });

  it('sends a test notification and turns push off', async () => {
    browser.subscribed = true;
    renderSection();

    await userEvent.click(await screen.findByRole('button', { name: 'Send a test notification' }));
    await screen.findByText('Test notification sent to 2 devices');

    await userEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    await screen.findByText('Push notifications are off for this device');
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'POST /api/push/test',
      'POST /api/push/unsubscribe',
    ]);
    expect(calls[1]?.body).toEqual({ endpoint: 'https://push.example/abc' });
  });

  it('tells an iPhone browser tab to install the app first, in Russian too', async () => {
    browser.support = 'install';
    renderSection('ru');
    expect(
      await screen.findByText(/push-уведомления работают только в установленном приложении/),
    ).toBeInTheDocument();
    const section = screen.getByRole('region', { name: 'Push-уведомления' });
    expect(within(section).queryByRole('button')).not.toBeInTheDocument();
  });

  it('explains blocked notifications and a server without push', async () => {
    Object.defineProperty(window, 'Notification', {
      value: { permission: 'denied', requestPermission },
      configurable: true,
    });
    const { unmount } = renderSection();
    expect(await screen.findByText(/Notifications are blocked for this site/)).toBeInTheDocument();
    unmount();

    server.use(http.get('/api/push/config', () => HttpResponse.json({ publicKey: null })));
    renderSection();
    await waitFor(() => {
      expect(
        screen.getByText('Push notifications are not set up on this server yet.'),
      ).toBeInTheDocument();
    });
    const section = screen.getByRole('region', { name: 'Push notifications' });
    expect(within(section).queryByRole('button')).not.toBeInTheDocument();
  });
});
