import type { ReactElement } from 'react';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { onlineManager } from '@tanstack/react-query';
import { beforeEach, describe, expect, it } from 'vitest';
import { sessionStore } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { Toaster } from '@/shared/ui/toast';
import { NotificationLevelMenu } from './notification-level-menu';

const CHANNEL = '0193b3a0-7c1e-7000-8000-000000000011';
const URL = '*/api/channels/:channelId/notification-level';

const menu = (channelName = 'general') => (
  <NotificationLevelMenu channelId={CHANNEL} channelName={channelName} />
);
// A toast outlives its test, so every failing one names its own channel.
const failure = (channelName: string) =>
  `Не удалось сохранить настройку уведомлений канала «${channelName}»`;

const render = (ui: ReactElement = menu()) =>
  renderWithApi(
    <>
      {ui}
      <Toaster />
    </>,
    { locale: 'ru' },
  );

/** What the "server" has; the PUTs it got. */
let stored = 'ALL';
let puts: unknown[] = [];

beforeEach(() => {
  stored = 'ALL';
  puts = [];
  server.use(
    http.get(URL, () => HttpResponse.json({ level: stored })),
    http.put(URL, async ({ request }) => {
      const body = (await request.json()) as { level: string };
      puts.push(body);
      stored = body.level;
      return HttpResponse.json(body);
    }),
  );
});

const trigger = (level: string) =>
  screen.findByRole('button', { name: `Уведомления канала: ${level}` });

describe('NotificationLevelMenu (UL-348)', () => {
  it('shows the current level and saves another one', async () => {
    stored = 'MENTIONS';
    const user = userEvent.setup();
    render();

    await user.click(await trigger('Только упоминания'));
    expect(screen.getByRole('menuitemradio', { name: 'Только упоминания' })).toBeChecked();
    expect(
      screen.getByRole('menuitemradio', { name: 'Все (пока только упоминания)' }),
    ).not.toBeChecked();
    await user.click(screen.getByRole('menuitemradio', { name: 'Ничего' }));

    expect(await trigger('Ничего')).toBeInTheDocument();
    await waitFor(() => {
      expect(puts).toEqual([{ level: 'NONE' }]);
    });
  });

  it('works from the keyboard and sends nothing for the level already chosen', async () => {
    const user = userEvent.setup();
    render();
    (await trigger('Все (пока только упоминания)')).focus();

    await user.keyboard('{Enter}');
    expect(
      screen.getByRole('menuitemradio', { name: 'Все (пока только упоминания)' }),
    ).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    await user.keyboard('{Enter}{ArrowDown}{Enter}');
    expect(await trigger('Только упоминания')).toBeInTheDocument();
    await waitFor(() => {
      expect(puts).toEqual([{ level: 'MENTIONS' }]);
    });
  });

  it('shows the choice at once and ignores another one while it is being saved', async () => {
    server.use(
      http.put(URL, async ({ request }) => {
        puts.push(await request.json());
        await delay('infinite');
      }),
    );
    const user = userEvent.setup();
    render();

    await user.click(await trigger('Все (пока только упоминания)'));
    await user.click(screen.getByRole('menuitemradio', { name: 'Ничего' }));
    await user.click(await trigger('Ничего'));

    const other = screen.getByRole('menuitemradio', { name: 'Только упоминания' });
    expect(other).toHaveAttribute('aria-disabled', 'true');
    expect(puts).toHaveLength(1);
  });

  it('takes the choice back and says so when saving fails', async () => {
    let failed = false;
    server.use(
      // The GET fails too once the PUT has: only the rollback can bring the old level back.
      http.get(URL, () =>
        failed ? HttpResponse.json({}, { status: 500 }) : HttpResponse.json({ level: stored }),
      ),
      http.put(URL, () => {
        failed = true;
        return HttpResponse.json({}, { status: 500 });
      }),
    );
    const user = userEvent.setup();
    render(menu('general'));

    await user.click(await trigger('Все (пока только упоминания)'));
    await user.click(screen.getByRole('menuitemradio', { name: 'Ничего' }));

    expect(await screen.findByText(failure('general'))).toBeInTheDocument();
    expect(await trigger('Все (пока только упоминания)')).toBeInTheDocument();
  });

  it('fails at once while offline instead of showing the choice as saved', async () => {
    server.use(http.put(URL, () => HttpResponse.error()));
    const user = userEvent.setup();
    render(menu('offline'));
    await user.click(await trigger('Все (пока только упоминания)'));

    onlineManager.setOnline(false);
    try {
      await user.click(screen.getByRole('menuitemradio', { name: 'Ничего' }));

      expect(await screen.findByText(failure('offline'))).toBeInTheDocument();
      expect(await trigger('Все (пока только упоминания)')).toBeInTheDocument();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('allows no second change while one is on its way, even from a reopened menu', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      // Every GET after the first fails: only the rollbacks decide what is shown.
      http.get(URL, () => HttpResponse.json({ level: 'ALL' }), { once: true }),
      http.get(URL, () => HttpResponse.json({}, { status: 500 })),
      http.put(URL, async ({ request }) => {
        puts.push(await request.json());
        if (puts.length === 1) await held;
        return HttpResponse.json({}, { status: 500 });
      }),
    );
    const user = userEvent.setup();
    const view = render(menu('twice'));
    await user.click(await trigger('Все (пока только упоминания)'));
    await user.click(screen.getByRole('menuitemradio', { name: 'Ничего' }));
    await trigger('Ничего');

    // Another channel and back: a new menu, the same change still on its way.
    view.rerender(<Toaster />);
    view.rerender(
      <>
        {menu('twice')}
        <Toaster />
      </>,
    );
    await user.click(await trigger('Ничего'));
    expect(screen.getByRole('menuitemradio', { name: 'Только упоминания' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await user.keyboard('{Escape}');
    release();
    expect(await screen.findByText(failure('twice'))).toBeInTheDocument();

    // The first was refused; so is the second. The confirmed level stays.
    await user.click(await trigger('Все (пока только упоминания)'));
    const second = screen.getByRole('menuitemradio', { name: 'Только упоминания' });
    await waitFor(() => {
      expect(second).not.toHaveAttribute('aria-disabled');
    });
    await user.click(second);
    await waitFor(() => {
      expect(puts).toEqual([{ level: 'NONE' }, { level: 'MENTIONS' }]);
    });
    expect(await trigger('Все (пока только упоминания)')).toBeInTheDocument();
  });

  it('keeps quiet about a failure that arrives after the session has ended', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let answered = false;
    server.use(
      http.put(URL, async () => {
        await held;
        answered = true;
        return HttpResponse.json({}, { status: 500 });
      }),
    );
    const user = userEvent.setup();
    render(menu('ended'));
    await user.click(await trigger('Все (пока только упоминания)'));
    await user.click(screen.getByRole('menuitemradio', { name: 'Ничего' }));
    await trigger('Ничего');

    // Signed out in another tab: the token goes, the generation stays.
    sessionStore.setState({ accessToken: 'token' });
    sessionStore.setState({ accessToken: undefined });
    release();
    await waitFor(() => {
      expect(answered).toBe(true);
    });
    await delay(50);

    expect(screen.queryByText(failure('ended'))).not.toBeInTheDocument();
  });

  it('says so even when the menu is gone before the save fails', async () => {
    let fail: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      fail = resolve;
    });
    server.use(
      http.put(URL, async () => {
        await held;
        return HttpResponse.json({}, { status: 500 });
      }),
    );
    const user = userEvent.setup();
    const view = render(menu('gone'));
    await user.click(await trigger('Все (пока только упоминания)'));
    await user.click(screen.getByRole('menuitemradio', { name: 'Ничего' }));
    await trigger('Ничего');

    // Another channel was opened.
    view.rerender(<Toaster />);
    fail();

    expect(await screen.findByText(failure('gone'))).toBeInTheDocument();
  });

  it('offers a retry when the level cannot be loaded', async () => {
    let failing = true;
    server.use(
      http.get(URL, () =>
        failing ? HttpResponse.json({}, { status: 500 }) : HttpResponse.json({ level: 'NONE' }),
      ),
    );
    const user = userEvent.setup();
    render();
    const closed = await screen.findByRole('button', { name: 'Уведомления канала' });
    await waitFor(() => {
      expect(closed).toBeEnabled();
    });

    await user.click(closed);
    expect(screen.queryByRole('menuitemradio')).not.toBeInTheDocument();
    failing = false;
    await user.click(screen.getByRole('menuitem', { name: 'Повторить' }));

    expect(await trigger('Ничего')).toBeInTheDocument();
  });

  it('is not there for a session that may not read the setting', async () => {
    server.use(http.get(URL, () => HttpResponse.json({}, { status: 403 })));
    render();

    await waitFor(() => {
      // Named: a toast of an earlier test may still be on screen with its close button.
      expect(screen.queryByRole('button', { name: /Уведомления канала/ })).not.toBeInTheDocument();
    });
  });
});
