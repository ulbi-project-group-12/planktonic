import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSignedOutFlag,
  createQueryClient,
  ensurePushBinding,
  getPushConfigQueryKey,
  sessionStore,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { goOffline, renderWithApi } from '@/shared/lib/testing';
import { Toaster } from '@/shared/ui/toast';
import { PushSettingsSection } from './push-settings-section';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
import { subscribeBrowser, unsubscribeBrowser } from '../model/browser-push';

const browser = vi.hoisted(
  (): {
    support: 'supported' | 'install' | 'unsupported';
    subscribed: boolean;
    revoked: boolean;
    asked: number;
  } => ({
    support: 'supported',
    subscribed: false,
    revoked: false,
    asked: 0,
  }),
);

vi.mock('../model/browser-push', () => ({
  pushSupport: () => browser.support,
  currentBrowserSubscription: () => {
    browser.asked += 1;
    return Promise.resolve(browser.subscribed ? { endpoint: 'https://push.example/abc' } : null);
  },
  subscribeBrowser: vi.fn(() => {
    browser.subscribed = true;
    return Promise.resolve({
      endpoint: 'https://push.example/abc',
      keys: { p256dh: 'p', auth: 'a' },
    });
  }),
  unsubscribeBrowser: vi.fn((mayDrop: () => boolean = () => true) => {
    if (!browser.subscribed || !mayDrop()) return Promise.resolve(undefined);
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
  browser.revoked = false;
  browser.asked = 0;
  calls.length = 0;
  requestPermission.mockReset().mockResolvedValue('granted');
  Object.defineProperty(window, 'Notification', {
    value: {
      // A browser holds a subscription only while notifications are allowed.
      get permission() {
        return browser.subscribed && !browser.revoked ? 'granted' : 'default';
      },
      requestPermission,
    },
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

  it('does not ask the push service without the permission', async () => {
    browser.subscribed = true;
    browser.revoked = true;
    renderSection();

    expect(await screen.findByRole('button', { name: 'Turn on' })).toBeEnabled();
    expect(browser.asked).toBe(0);
    expect(calls).toEqual([]);
  });

  it('sends a test notification and turns push off', async () => {
    browser.subscribed = true;
    renderSection();

    await userEvent.click(await screen.findByRole('button', { name: 'Send a test notification' }));
    await screen.findByText('Test notification sent to 2 devices');

    await userEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    await screen.findByText('Push notifications are off for this device');
    const actions = calls.filter(({ method }) => method === 'POST');
    expect(actions.map(({ path }) => path)).toEqual(['/api/push/test', '/api/push/unsubscribe']);
    expect(actions[1]?.body).toEqual({ endpoint: 'https://push.example/abc' });
  });

  it('says so at once without a network, and shows what is left in the browser (UL-843)', async () => {
    browser.subscribed = true;
    renderSection();
    const turnOff = await screen.findByRole('button', { name: 'Turn off' });
    const network = goOffline(server);
    await userEvent.click(turnOff);

    expect(
      await screen.findByText('Check your internet connection and try again.'),
    ).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Turn on' })).toBeEnabled();
    expect(await network.comeBack()).toEqual([]);
  });

  it('tells the api about an existing browser subscription once per visit', async () => {
    browser.subscribed = true;
    renderSection();
    await screen.findByRole('button', { name: 'Turn off' });
    await waitFor(() => {
      expect(calls).toEqual([
        {
          method: 'PUT',
          path: '/api/push/subscriptions',
          body: { endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } },
        },
      ]);
    });
  });

  describe('opened without a network, with the settings already read (UL-843)', () => {
    const PUT = 'PUT /api/push/subscriptions';
    const openOffline = async () => {
      browser.subscribed = true;
      const queryClient = createQueryClient({ retry: false });
      queryClient.setQueryData(getPushConfigQueryKey(), { publicKey: 'AQID' });
      vi.mocked(subscribeBrowser).mockClear();
      const network = goOffline(server);
      renderWithApi(<PushSettingsSection />, { queryClient });
      await waitFor(() => {
        expect(subscribeBrowser).toHaveBeenCalledOnce();
      });
      return network;
    };

    it('tells the api about the subscription when the network is back', async () => {
      const network = await openOffline();
      expect(await network.comeBack()).toEqual([PUT]);
      expect(calls).toHaveLength(1);
    });

    it('does not bind a browser that has been turned off meanwhile', async () => {
      const network = await openOffline();
      await userEvent.click(await screen.findByRole('button', { name: 'Turn off' }));
      await screen.findByRole('button', { name: 'Turn on' });
      expect(await network.comeBack()).toEqual([]);
    });

    it('does not bind the browser to the next account', async () => {
      startTestSession();
      const network = await openOffline();
      await leaveFromAnotherTab();
      sessionStore.setState({ accessToken: 'token-of-the-next-account' });
      expect(await network.comeBack()).toEqual([]);
    });

    it('fails at once on a press of Turn on', async () => {
      const network = goOffline(server);
      const queryClient = createQueryClient({ retry: false });
      queryClient.setQueryData(getPushConfigQueryKey(), { publicKey: 'AQID' });
      renderWithApi(<PushSettingsSection />, { queryClient });
      await userEvent.click(await screen.findByRole('button', { name: 'Turn on' }));
      await waitFor(() => {
        expect(browser.subscribed).toBe(false);
        expect(screen.getByRole('button', { name: 'Turn on' })).toBeEnabled();
      });
      expect(await network.comeBack()).toEqual([]);
    });
  });

  it('rolls the browser back when the api does not save the subscription', async () => {
    server.use(
      http.put('/api/push/subscriptions', () =>
        HttpResponse.json(
          { statusCode: 503, code: 'push.not_configured', message: 'Not set up' },
          { status: 503 },
        ),
      ),
    );
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on' }));

    await screen.findByText('Could not change push notifications');
    expect(browser.subscribed).toBe(false);
    expect(await screen.findByRole('button', { name: 'Turn on' })).toBeInTheDocument();
  });

  it('says so when the push settings cannot be loaded', async () => {
    server.use(http.get('/api/push/config', () => HttpResponse.error()));
    renderSection();
    expect(
      await screen.findByText('Could not load the push settings. Reload the page to try again.'),
    ).toBeInTheDocument();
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

describe('a permission answered after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('subscribes nobody %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    let allow: (permission: NotificationPermission) => void = () => undefined;
    requestPermission.mockReturnValue(
      new Promise((resolve) => {
        allow = resolve;
      }),
    );
    vi.mocked(subscribeBrowser).mockClear();
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on' }));

    await leaveFromAnotherTab({ nextUserSignsIn });
    allow('granted');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Turn on' })).toBeEnabled();
    });

    expect(subscribeBrowser).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(screen.queryByText(/turned on/i)).not.toBeInTheDocument();
  });
});

describe('the subscription of an action that outlived its session', () => {
  /** Who uses the browser once the first person has signed out in another tab. */
  const next = [
    ['is dropped while nobody is signed in', 'nobody', false],
    ['stays for the person who signed in here', 'here', true],
    ['stays for the person who signed in in another tab', 'other tab', true],
  ] as const;

  /** Toasts of the earlier tests are still on screen: only the number can tell a new one. */
  const countOf = (text: string) => screen.queryAllByText(text).length;

  /** Lets an action that is over report itself. */
  const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

  async function endSession(who: (typeof next)[number][1]) {
    await leaveFromAnotherTab({ nextUserSignsIn: who === 'here' });
    // A finished sign-in takes the shared sign-out marker away; this tab stays signed out.
    if (who === 'other tab') clearSignedOutFlag();
  }

  it.each(next)('%s (the browser subscribed late)', async (_name, who, kept) => {
    startTestSession();
    let subscribed: () => void = () => undefined;
    vi.mocked(subscribeBrowser).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          subscribed = () => {
            browser.subscribed = true;
            resolve({ endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } });
          };
        }),
    );
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on' }));
    vi.mocked(unsubscribeBrowser).mockClear();

    await endSession(who);
    subscribed();
    await waitFor(() => {
      expect(unsubscribeBrowser).toHaveBeenCalledOnce();
    });

    expect(browser.subscribed).toBe(kept);
  });

  it.each(next)('%s (the api refused it late)', async (_name, who, kept) => {
    startTestSession();
    const held = holdAnswer(() => new HttpResponse(null, { status: 500 }));
    server.use(http.put('/api/push/subscriptions', held.handler));
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on' }));
    await held.asked;
    const failures = countOf('Could not change push notifications');
    vi.mocked(unsubscribeBrowser).mockClear();

    await endSession(who);
    held.answer();
    await waitFor(() => {
      expect(unsubscribeBrowser).toHaveBeenCalledOnce();
    });

    await settle();
    expect(browser.subscribed).toBe(kept);
    expect(countOf('Could not change push notifications')).toBe(failures);
  });

  it.each(next)('%s (turned off late), and the api is not asked', async (_name, who, kept) => {
    startTestSession();
    browser.subscribed = true;
    let read: () => void = () => undefined;
    const reading = new Promise<void>((resolve) => {
      read = resolve;
    });
    vi.mocked(unsubscribeBrowser).mockImplementationOnce(async (mayDrop = () => true) => {
      await reading;
      if (!mayDrop()) return undefined;
      browser.subscribed = false;
      return 'https://push.example/abc';
    });
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: 'Turn off' }));
    const successes = countOf('Push notifications are off for this device');

    await endSession(who);
    read();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: kept ? 'Turn off' : 'Turn on' })).toBeEnabled();
    });
    await settle();

    expect(browser.subscribed).toBe(kept);
    expect(calls.filter(({ path }) => path === '/api/push/unsubscribe')).toEqual([]);
    expect(countOf('Push notifications are off for this device')).toBe(successes);
  });
});

describe('one queue with the saves of a session start (UL-818)', () => {
  const token = (sid: string) => `header.${btoa(JSON.stringify({ sub: 'user-a', sid }))}.signature`;

  /** Signed in with a granted permission, and every save is held until its `answer()`. */
  function holdSaves() {
    startTestSession();
    sessionStore.setState({ accessToken: token('session-1') });
    browser.subscribed = true;
    Object.defineProperty(window, 'Notification', {
      value: { permission: 'granted', requestPermission },
      configurable: true,
    });
    const subscription = {
      toJSON: () => ({ endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } }),
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        getRegistration: () =>
          Promise.resolve({
            pushManager: { getSubscription: () => Promise.resolve(subscription) },
          }),
      },
    });
    const sent: (string | null)[] = [];
    const answers: (() => void)[] = [];
    server.use(
      http.put('/api/push/subscriptions', async ({ request }) => {
        sent.push(request.headers.get('authorization'));
        await new Promise<void>((resolve) => answers.push(resolve));
        return new HttpResponse(null, { status: 204 });
      }),
    );
    return { sent, answer: () => answers.shift()?.() };
  }

  const pause = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));

  afterEach(() => {
    Reflect.deleteProperty(navigator, 'serviceWorker');
  });

  it('sends the save of a new session again after a slow one of this page', async () => {
    const saves = holdSaves();
    renderSection();
    await waitFor(() => {
      expect(saves.sent).toEqual([`Bearer ${token('session-1')}`]);
    });

    // A neighbour tab signed in, and this tab's refresh got the token of that session. The app
    // watches the token from its start; here from now on, so that only this page's save is held.
    sessionStore.setState({ accessToken: undefined });
    ensurePushBinding();
    sessionStore.setState({ accessToken: token('session-2') });
    const [page, next] = [`Bearer ${token('session-1')}`, `Bearer ${token('session-2')}`];
    await waitFor(() => {
      expect(saves.sent).toEqual([page, next]);
    });

    saves.answer();
    saves.answer();
    await waitFor(() => {
      expect(saves.sent).toEqual([page, next, next]);
    });
    saves.answer();
    await pause();
  });

  it('does not send the save of this page for the account that signed in during its wait', async () => {
    const saves = holdSaves();
    // The watcher of the test before is still on: the start of this session is saved first.
    ensurePushBinding();
    sessionStore.setState({ accessToken: token('session-3') });
    await waitFor(() => {
      expect(saves.sent).toHaveLength(1);
    });
    vi.mocked(subscribeBrowser).mockClear();
    renderSection();
    await waitFor(() => {
      expect(subscribeBrowser).toHaveBeenCalledOnce();
    });
    await pause();
    expect(saves.sent).toHaveLength(1);
    const { asked } = browser;

    await leaveFromAnotherTab({ nextUserSignsIn: true });
    const next = `Bearer ${sessionStore.getState().accessToken!}`;
    await waitFor(() => {
      expect(saves.sent).toHaveLength(2);
    });
    saves.answer();
    saves.answer();
    await waitFor(() => {
      expect(saves.sent).toHaveLength(3);
    });
    saves.answer();
    await pause();
    // The next account's own save, at once and again; the page's would be one more.
    expect(saves.sent.slice(1)).toEqual([next, next]);
    // Nor does the page's save ask the push service any more (UL-1078).
    expect(browser.asked).toBe(asked);
    saves.answer();
  });
});
