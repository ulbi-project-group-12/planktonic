import type { ReactElement } from 'react';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { DndSwitcher } from './dnd-switcher';

// The mock user lives in Europe/Berlin: ends are shown in that zone, whatever the machine's zone.
const timeIn = (moment: Date, locale: 'ru' | 'en') =>
  new Intl.DateTimeFormat(locale, {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Europe/Berlin',
  }).format(moment);

const renderRu = (ui: ReactElement) => renderWithApi(ui, { locale: 'ru' });

/** The trigger once the status has loaded: it is disabled while the GET is in flight. */
async function readyTrigger(name: string | RegExp) {
  const trigger = await screen.findByRole('button', { name });
  await waitFor(() => {
    expect(trigger).toBeEnabled();
  });
  return trigger;
}

describe('DndSwitcher', () => {
  beforeEach(() => {
    // Midday in Berlin: an end an hour away stays on the same day, so the label is time-only.
    // Only Date is faked; timers, msw and user-event run on the real clock.
    vi.useFakeTimers({ now: new Date('2026-12-10T11:00:00.000Z'), toFake: ['Date'] });
    // The default mock keeps "do not disturb" between tests; each test starts from "off".
    server.use(http.get('*/api/users/me/dnd', () => HttpResponse.json({ until: null })));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('is off by default', async () => {
    renderRu(<DndSwitcher />);
    const trigger = await screen.findByRole('button', { name: 'Не беспокоить' });
    // Disabled while the status loads.
    await waitFor(() => {
      expect(trigger).toBeEnabled();
    });
  });

  it('has its own sign and a tooltip, on keyboard focus too', async () => {
    const user = userEvent.setup();
    renderRu(<DndSwitcher />);
    const trigger = await readyTrigger('Не беспокоить');
    // Not the notification center's bell (UL-755).
    expect(trigger.querySelector('svg')).toHaveClass('lucide-circle-minus');
    expect(trigger.querySelector('svg')).not.toHaveClass('fill-brand-primary');

    await user.tab();

    expect(trigger).toHaveFocus();
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Не беспокоить');
  });

  it('leaves no tooltip up when the closing menu hands focus back', async () => {
    const user = userEvent.setup();
    renderRu(<DndSwitcher />);
    const trigger = await readyTrigger('Не беспокоить');

    await user.click(trigger);
    // Not over the open menu either.
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    await user.keyboard('{Escape}');

    await waitFor(() => {
      expect(trigger).toHaveFocus();
    });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('shows the tooltip on Tab after a right click outside closed the menu', async () => {
    // The open menu takes pointer events away from the page: the click outside still happens.
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    renderRu(<DndSwitcher />);
    const trigger = await readyTrigger('Не беспокоить');

    await user.click(trigger);
    await user.pointer({ keys: '[MouseRight]', target: document.body });
    await waitFor(() => {
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
    expect(trigger).not.toHaveFocus();
    await user.tab();

    expect(trigger).toHaveFocus();
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Не беспокоить');
  });

  it('gets the focus back, with no tooltip, when the time dialog closes', async () => {
    const user = userEvent.setup();
    renderRu(<DndSwitcher />);
    const trigger = await readyTrigger('Не беспокоить');

    await user.click(trigger);
    await user.click(screen.getByRole('menuitem', { name: /До времени/ }));
    await screen.findByLabelText('Дата и время');
    await user.keyboard('{Escape}');

    await waitFor(() => {
      expect(trigger).toHaveFocus();
    });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('switches on for an hour and shows the end in the profile zone', async () => {
    const user = userEvent.setup();
    renderRu(<DndSwitcher />);
    const before = Date.now();

    await user.click(await readyTrigger('Не беспокоить'));
    await user.click(screen.getByRole('menuitem', { name: /На 1 час/ }));

    const end = new Date(before + 60 * 60 * 1000);
    const trigger = await screen.findByRole('button', { name: /^Не беспокоить до / });
    // A minute boundary may pass between `before` and the request.
    const labels = [end, new Date(end.getTime() + 60_000)].map(
      (moment) => `Не беспокоить до ${timeIn(moment, 'ru')}`,
    );
    expect(labels).toContain(trigger.getAttribute('aria-label'));
  });

  it('shows an active period and switches it off', async () => {
    const until = new Date(Date.now() + 30 * 60 * 1000);
    server.use(
      http.get('*/api/users/me/dnd', () => HttpResponse.json({ until: until.toISOString() })),
    );
    let cleared = false;
    server.use(
      http.delete('*/api/users/me/dnd', () => {
        cleared = true;
        return HttpResponse.json({ until: null });
      }),
    );
    const user = userEvent.setup();
    renderRu(<DndSwitcher />);

    const label = `Не беспокоить до ${timeIn(until, 'ru')}`;
    const active = await readyTrigger(label);
    expect(active.querySelector('svg')).toHaveClass('fill-brand-primary');
    await user.click(active);
    expect(screen.getByText(`Приостановлено до ${timeIn(until, 'ru')}`)).toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: /Выключить/ }));

    expect(await screen.findByRole('button', { name: 'Не беспокоить' })).toBeInTheDocument();
    expect(cleared).toBe(true);
  });

  it('treats an end that has passed as off', async () => {
    server.use(
      http.get('*/api/users/me/dnd', () =>
        HttpResponse.json({ until: new Date(Date.now() - 1000).toISOString() }),
      ),
    );
    renderRu(<DndSwitcher />);
    const trigger = await screen.findByRole('button', { name: 'Не беспокоить' });
    // Disabled while the status loads.
    await waitFor(() => {
      expect(trigger).toBeEnabled();
    });
  });

  it('sends a chosen time read in the profile zone', async () => {
    const bodies: unknown[] = [];
    server.use(
      http.put('*/api/users/me/dnd', async ({ request }) => {
        const body = (await request.json()) as { until: string };
        bodies.push(body);
        return HttpResponse.json({ until: new Date(body.until).toISOString() });
      }),
    );
    const user = userEvent.setup();
    renderRu(<DndSwitcher />);

    await user.click(await readyTrigger('Не беспокоить'));
    await user.click(screen.getByRole('menuitem', { name: /До времени/ }));
    const field = await screen.findByLabelText('Дата и время');
    // Tomorrow 21:30 in Berlin, whatever the zone of the machine running the test.
    const tomorrow = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Berlin',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(Date.now() + 24 * 60 * 60 * 1000));
    fireEvent.change(field, { target: { value: `${tomorrow}T21:30` } });
    await user.click(screen.getByRole('button', { name: 'Включить' }));

    await waitFor(() => {
      expect(bodies).toHaveLength(1);
    });
    const sent = bodies[0] as { preset: string; until: string };
    expect(sent.preset).toBe('until');
    expect(timeIn(new Date(sent.until), 'ru')).toBe('21:30');
    await waitFor(() => {
      expect(screen.queryByLabelText('Дата и время')).not.toBeInTheDocument();
    });
  });

  it('shows the api reason under the field', async () => {
    server.use(
      http.put('*/api/users/me/dnd', () =>
        HttpResponse.json(
          {
            statusCode: 400,
            code: 'validation.failed',
            message: 'Validation failed',
            issues: [
              { path: 'until', code: 'dnd.until_in_past', message: 'Must be in the future' },
            ],
          },
          { status: 400 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderRu(<DndSwitcher />);

    await user.click(await readyTrigger('Не беспокоить'));
    await user.click(screen.getByRole('menuitem', { name: /До времени/ }));
    await screen.findByLabelText('Дата и время');
    await user.click(screen.getByRole('button', { name: 'Включить' }));

    expect(await screen.findByText('Время окончания должно быть в будущем.')).toBeInTheDocument();
  });
});
