import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, delay, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { ReauthModal } from './reauth-modal';

const window = { method: 'email_code', expiresAt: '2026-12-11T12:10:00.000Z' };

describe('ReauthModal', () => {
  it('mails a code to a passwordless account and confirms with it (UL-484)', async () => {
    let reauthBody: unknown;
    let codesSent = 0;
    server.use(
      http.get('*/api/auth/reauth', () =>
        HttpResponse.json({ method: 'email_code', expiresAt: null }),
      ),
      http.post('*/api/auth/reauth/code', () => {
        codesSent += 1;
        return HttpResponse.json({ expiresAt: window.expiresAt, resendAfterSeconds: 60 });
      }),
      http.post('*/api/auth/reauth', async ({ request }) => {
        reauthBody = await request.json();
        return HttpResponse.json(window);
      }),
    );
    const onConfirmed = vi.fn();
    const user = userEvent.setup();
    renderWithApi(<ReauthModal isShown onClose={vi.fn()} onConfirmed={onConfirmed} />, {
      locale: 'en',
    });

    expect(screen.queryByLabelText('Code from the email')).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Email me a code' }));
    expect(codesSent).toBe(1);
    await user.type(await screen.findByLabelText('Code from the email'), '65a4321');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));

    await waitFor(() => {
      expect(onConfirmed).toHaveBeenCalledTimes(1);
    });
    expect(reauthBody).toEqual({ code: '654321' });
  });

  it('shows a wrong code and does not confirm', async () => {
    server.use(
      http.get('*/api/auth/reauth', () =>
        HttpResponse.json({ method: 'email_code', expiresAt: null }),
      ),
      http.post('*/api/auth/reauth/code', () =>
        HttpResponse.json({ expiresAt: window.expiresAt, resendAfterSeconds: 60 }),
      ),
      http.post('*/api/auth/reauth', () =>
        HttpResponse.json(
          {
            statusCode: 403,
            code: 'auth.reauth_invalid',
            message: 'Incorrect password or code',
            error: 'Forbidden',
          },
          { status: 403 },
        ),
      ),
    );
    const onConfirmed = vi.fn();
    const user = userEvent.setup();
    renderWithApi(<ReauthModal isShown onClose={vi.fn()} onConfirmed={onConfirmed} />, {
      locale: 'en',
    });

    await user.click(await screen.findByRole('button', { name: 'Email me a code' }));
    await user.type(await screen.findByLabelText('Code from the email'), '111111');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));

    expect(await screen.findByText('Incorrect password or code.')).toBeVisible();
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it('does not repeat the refused step when cancelled while the check is in flight', async () => {
    let answered = false;
    server.use(
      http.get('*/api/auth/reauth', () =>
        HttpResponse.json({ method: 'password', expiresAt: null }),
      ),
      http.post('*/api/auth/reauth', async () => {
        await delay(100);
        answered = true;
        return HttpResponse.json({ ...window, method: 'password' });
      }),
    );
    const onConfirmed = vi.fn();
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderWithApi(<ReauthModal isShown onClose={onClose} onConfirmed={onConfirmed} />, {
      locale: 'en',
    });

    await user.type(await screen.findByLabelText('Password'), 'my-passphrase');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(answered).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onConfirmed).not.toHaveBeenCalled();
  });
});
