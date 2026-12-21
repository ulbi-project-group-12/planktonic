import type { ReactElement } from 'react';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { Toaster } from '@/shared/ui/toast';
import { NotificationLevelMenu } from './notification-level-menu';

const CHANNEL = '0193b3a0-7c1e-7000-8000-000000000011';
const URL = '*/api/channels/:channelId/notification-level';

const render = (ui: ReactElement = <NotificationLevelMenu channelId={CHANNEL} />) =>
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
    expect(screen.getByRole('menuitemradio', { name: 'Все уведомления' })).not.toBeChecked();
    await user.click(screen.getByRole('menuitemradio', { name: 'Ничего' }));

    expect(await trigger('Ничего')).toBeInTheDocument();
    await waitFor(() => {
      expect(puts).toEqual([{ level: 'NONE' }]);
    });
  });

  it('works from the keyboard and sends nothing for the level already chosen', async () => {
    const user = userEvent.setup();
    render();
    (await trigger('Все уведомления')).focus();

    await user.keyboard('{Enter}');
    expect(screen.getByRole('menuitemradio', { name: 'Все уведомления' })).toHaveFocus();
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

    await user.click(await trigger('Все уведомления'));
    await user.click(screen.getByRole('menuitemradio', { name: 'Ничего' }));
    await user.click(await trigger('Ничего'));

    const other = screen.getByRole('menuitemradio', { name: 'Только упоминания' });
    expect(other).toHaveAttribute('aria-disabled', 'true');
    expect(puts).toHaveLength(1);
  });

  it('takes the choice back and says so when saving fails', async () => {
    server.use(http.put(URL, () => HttpResponse.json({}, { status: 500 })));
    const user = userEvent.setup();
    render();

    await user.click(await trigger('Все уведомления'));
    await user.click(screen.getByRole('menuitemradio', { name: 'Ничего' }));

    expect(
      await screen.findByText('Не удалось сохранить настройку уведомлений'),
    ).toBeInTheDocument();
    expect(await trigger('Все уведомления')).toBeInTheDocument();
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
