import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { TwoFactorRecoveryRequest } from './two-factor-recovery-request';

const TICKET = 'two-factor-ticket-with-enough-length';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('TwoFactorRecoveryRequest', () => {
  it('sends the sign-in ticket only after the person opens the action and confirms it', async () => {
    const requestRecovery = vi.fn(async ({ request }: { request: Request }) => {
      expect(await request.json()).toEqual({ ticket: TICKET });
      return HttpResponse.json({ executeAt: '2026-12-15T12:00:00.000Z' });
    });
    server.use(http.post('*/api/auth/login/two-factor/recovery', requestRecovery));
    const user = userEvent.setup();
    renderWithApi(<TwoFactorRecoveryRequest ticket={TICKET} />);

    await user.click(
      screen.getByRole('button', { name: 'No access to the app or recovery codes?' }),
    );
    expect(screen.getByText('Recover account access')).toBeVisible();
    expect(requestRecovery).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Send recovery email' }));
    expect(await screen.findByText('Recovery email sent')).toBeVisible();
    expect(requestRecovery).toHaveBeenCalledTimes(1);
  });

  it('formats the recovery deadline in the browser time zone instead of the server default', async () => {
    const realResolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions;
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (
      this: Intl.DateTimeFormat,
    ) {
      return { ...realResolvedOptions.call(this), timeZone: 'America/Los_Angeles' };
    });
    server.use(
      http.post('*/api/auth/login/two-factor/recovery', () =>
        HttpResponse.json({ executeAt: '2026-12-15T12:00:00.000Z' }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<TwoFactorRecoveryRequest ticket={TICKET} />);

    await user.click(
      screen.getByRole('button', { name: 'No access to the app or recovery codes?' }),
    );
    await user.click(screen.getByRole('button', { name: 'Send recovery email' }));

    expect(await screen.findByText(/4:00 AM/)).toBeVisible();
  });
});
