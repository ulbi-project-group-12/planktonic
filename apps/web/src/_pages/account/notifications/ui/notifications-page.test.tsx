import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionStore, setAccessTokenProvider } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { NotificationSettingsPage } from './notifications-page';

// Radix (Switch, Checkbox) uses ResizeObserver, which jsdom lacks.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

function status(body: { available: boolean; linked: boolean; linkedAt: string | null }) {
  server.use(http.get('*/api/users/me/telegram', () => HttpResponse.json(body)));
}

// The page shows every section: without a status the Telegram one would render its load error.
beforeEach(() => {
  status({ available: true, linked: false, linkedAt: null });
});

describe('NotificationSettingsPage: working hours', () => {
  it('starts switched off with weekdays 9–18 and the profile zone in the hint', async () => {
    renderWithApi(<NotificationSettingsPage />, { locale: 'ru' });

    const toggle = await screen.findByRole('switch', { name: /только в рабочие часы/ });
    expect(toggle).not.toBeChecked();
    // The zone comes from the profile request, which may land after the hours.
    expect(await screen.findByText(/Europe\/Berlin/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Пн' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Сб' })).not.toBeChecked();
  });

  it('saves the chosen hours', async () => {
    const bodies: unknown[] = [];
    server.use(
      http.put('*/api/users/me/work-hours', async ({ request }) => {
        const body = (await request.json()) as { workHours: unknown };
        bodies.push(body);
        return HttpResponse.json(body);
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<NotificationSettingsPage />, { locale: 'ru' });

    await user.click(await screen.findByRole('switch', { name: /только в рабочие часы/ }));
    await user.click(screen.getByRole('checkbox', { name: 'Пт' }));
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));

    await waitFor(() => {
      expect(bodies).toEqual([{ workHours: { days: [1, 2, 3, 4], start: '09:00', end: '18:00' } }]);
    });
  });

  it('refuses an end before the start without calling the api', async () => {
    let called = false;
    server.use(
      http.put('*/api/users/me/work-hours', () => {
        called = true;
        return HttpResponse.json({ workHours: null });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<NotificationSettingsPage />, { locale: 'ru' });

    await user.click(await screen.findByRole('switch', { name: /только в рабочие часы/ }));
    const end = screen.getByLabelText('Конец');
    await user.clear(end);
    await user.type(end, '08:00');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Конец должен быть позже начала');
    expect(called).toBe(false);
  });

  it('shows stored hours switched on', async () => {
    server.use(
      http.get('*/api/users/me/work-hours', () =>
        HttpResponse.json({ workHours: { days: [6, 7], start: '10:00', end: '14:00' } }),
      ),
    );
    renderWithApi(<NotificationSettingsPage />, { locale: 'ru' });

    expect(await screen.findByRole('switch', { name: /только в рабочие часы/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Сб' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Пн' })).not.toBeChecked();
    expect(screen.getByLabelText('Начало')).toHaveValue('10:00');
  });
});

const TOKEN = 'A'.repeat(43);
const LINK = `https://t.me/test_bot?start=${TOKEN}`;

describe('NotificationSettingsPage: Telegram', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: 'the-access-token' });
    setAccessTokenProvider(undefined);
  });

  it('offers linking, then shows the one-time t.me link to open', async () => {
    status({ available: true, linked: false, linkedAt: null });
    const start = vi.fn(() =>
      HttpResponse.json({ url: LINK, expiresAt: new Date(Date.now() + 600_000).toISOString() }),
    );
    server.use(http.post('*/api/users/me/telegram/link', start));
    const user = userEvent.setup();
    renderWithApi(<NotificationSettingsPage />, { locale: 'en' });

    expect(await screen.findByRole('heading', { name: 'Notifications' })).toBeInTheDocument();
    expect(await screen.findByText(/^Not linked/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Link Telegram' }));

    const open = await screen.findByRole('link', { name: 'Open Telegram' });
    expect(open).toHaveAttribute('href', LINK);
    expect(open).toHaveAttribute('target', '_blank');
    expect(start).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Link Telegram' })).not.toBeInTheDocument();
  });

  it('turns to "linked" once the bot linked the chat, and drops the spent link', async () => {
    status({ available: true, linked: false, linkedAt: null });
    server.use(
      http.post('*/api/users/me/telegram/link', () =>
        HttpResponse.json({ url: LINK, expiresAt: new Date(Date.now() + 600_000).toISOString() }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<NotificationSettingsPage />, { locale: 'en' });
    await user.click(await screen.findByRole('button', { name: 'Link Telegram' }));
    await screen.findByRole('link', { name: 'Open Telegram' });

    status({ available: true, linked: true, linkedAt: '2026-12-10T12:01:00.000Z' });
    await waitFor(
      () => {
        expect(screen.getByText('Linked Dec 10, 2026')).toBeInTheDocument();
      },
      { timeout: 10_000 },
    );
    expect(screen.queryByRole('link', { name: 'Open Telegram' })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Telegram is linked');
    expect(screen.getByRole('button', { name: 'Link another account' })).toBeInTheDocument();
    // A real 3 s poll: more than vitest's default 5 s per test on a slow runner.
  }, 15_000);

  it('says so, without a button, when the server has no bot', async () => {
    status({ available: false, linked: false, linkedAt: null });
    renderWithApi(<NotificationSettingsPage />, { locale: 'ru' });
    expect(await screen.findByText('Telegram на этом сервере не настроен')).toBeInTheDocument();
    for (const name of ['Привязать Telegram', 'Отвязать', 'Привязать другой аккаунт']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
  });

  it('shows the error text when the api refuses the link', async () => {
    status({ available: true, linked: false, linkedAt: null });
    server.use(
      http.post('*/api/users/me/telegram/link', () =>
        HttpResponse.json(
          {
            statusCode: 503,
            code: 'telegram.unavailable',
            message: 'Telegram is unavailable on this server',
            error: 'Service Unavailable',
          },
          { status: 503 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<NotificationSettingsPage />, { locale: 'en' });
    await user.click(await screen.findByRole('button', { name: 'Link Telegram' }));
    expect(await screen.findByText('Couldn’t create a link')).toBeInTheDocument();
    expect(screen.getByText('The Telegram bot is not set up on this server.')).toBeInTheDocument();
  });

  it('unlinks after the click and shows "not linked" again', async () => {
    let linked = true;
    server.use(
      http.get('*/api/users/me/telegram', () =>
        HttpResponse.json({
          available: true,
          linked,
          linkedAt: linked ? '2026-12-01T10:00:00.000Z' : null,
        }),
      ),
    );
    const remove = vi.fn(() => {
      linked = false;
      return new HttpResponse(null, { status: 204 });
    });
    server.use(http.delete('*/api/users/me/telegram', remove));
    const user = userEvent.setup();
    renderWithApi(<NotificationSettingsPage />, { locale: 'en' });

    expect(await screen.findByText('Linked Dec 1, 2026')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Unlink' }));

    expect(await screen.findByText(/^Not linked/)).toBeInTheDocument();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Unlink' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Link Telegram' })).toBeInTheDocument();
  });

  it('keeps the link and shows the error when unlinking fails', async () => {
    status({ available: true, linked: true, linkedAt: '2026-12-01T10:00:00.000Z' });
    server.use(
      http.delete('*/api/users/me/telegram', () =>
        HttpResponse.json(
          { statusCode: 500, message: 'Internal server error', error: 'Internal Server Error' },
          { status: 500 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<NotificationSettingsPage />, { locale: 'en' });

    await user.click(await screen.findByRole('button', { name: 'Unlink' }));

    expect(await screen.findByText('Couldn’t unlink Telegram')).toBeInTheDocument();
    expect(screen.getByText('Linked Dec 1, 2026')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Unlink' })).toBeInTheDocument();
  });
});
