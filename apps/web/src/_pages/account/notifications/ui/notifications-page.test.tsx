import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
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
