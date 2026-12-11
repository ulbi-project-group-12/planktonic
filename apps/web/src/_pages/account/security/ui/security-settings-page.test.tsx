import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAccessTokenProvider, setRefreshHandler } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { SecuritySettingsPage } from './security-settings-page';

vi.mock('qrcode', () => ({
  toCanvas: vi.fn().mockResolvedValue(undefined),
}));

const secret = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const otpauthUrl = `otpauth://totp/product:ada@example.com?secret=${secret}&issuer=product`;

describe('SecuritySettingsPage', () => {
  afterEach(() => {
    setAccessTokenProvider(undefined);
    setRefreshHandler(undefined);
  });

  it('starts TOTP setup, shows the manual key and QR, and shows recovery codes once after confirmation', async () => {
    let enabled = false;
    let confirmedCode: unknown;
    server.use(
      http.get('*/api/auth/two-factor', () =>
        HttpResponse.json({ enabled, recoveryCodesRemaining: enabled ? 10 : 0 }),
      ),
      http.post('*/api/auth/two-factor/setup', () =>
        HttpResponse.json({
          secret,
          otpauthUrl,
        }),
      ),
      http.post('*/api/auth/two-factor/confirm', async ({ request }) => {
        confirmedCode = await request.json();
        enabled = true;
        return HttpResponse.json({ recoveryCodes: ['AAAA-BBBB', 'CCCC-DDDD'] });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<SecuritySettingsPage />, { locale: 'en' });

    await user.click(
      await screen.findByRole('button', { name: 'Enable two-factor authentication' }),
    );

    await user.click(screen.getByRole('button', { name: 'I have an app' }));
    expect(
      screen.getByRole('img', { name: 'QR code for an authenticator app' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open in app' })).toBeVisible();
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('a[href^="otpauth:"]')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Enter the key manually' }));
    expect(await screen.findByText(secret)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.type(screen.getByLabelText('Authentication code'), '12ab3456c');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));

    expect(await screen.findByText('Save recovery codes')).toBeVisible();
    expect(screen.getByText('AAAA-BBBB')).toBeVisible();
    expect(screen.getByText('CCCC-DDDD')).toBeVisible();
    expect(confirmedCode).toEqual({ code: '123456' });

    await user.click(screen.getByRole('button', { name: 'I saved the codes' }));
    expect(screen.queryByText('AAAA-BBBB')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText('Enabled')).toBeVisible();
    });
  });

  it('asks for the password when setup needs a fresh re-authentication, then repeats the setup (UL-484)', async () => {
    let reauthenticated = false;
    let reauthBody: unknown;
    server.use(
      http.get('*/api/auth/two-factor', () =>
        HttpResponse.json({ enabled: false, recoveryCodesRemaining: 0 }),
      ),
      http.get('*/api/auth/reauth', () =>
        HttpResponse.json({ method: 'password', expiresAt: null }),
      ),
      http.post('*/api/auth/reauth', async ({ request }) => {
        reauthBody = await request.json();
        reauthenticated = true;
        return HttpResponse.json({ method: 'password', expiresAt: '2026-12-11T12:10:00.000Z' });
      }),
      http.post('*/api/auth/two-factor/setup', () =>
        reauthenticated
          ? HttpResponse.json({ secret, otpauthUrl })
          : HttpResponse.json(
              {
                statusCode: 403,
                code: 'auth.reauth_required',
                message: 'Confirm it is you to continue',
                error: 'Forbidden',
              },
              { status: 403 },
            ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<SecuritySettingsPage />, { locale: 'en' });

    await user.click(
      await screen.findByRole('button', { name: 'Enable two-factor authentication' }),
    );
    await user.click(screen.getByRole('button', { name: 'I have an app' }));

    expect(await screen.findByRole('dialog', { name: 'Confirm it’s you' })).toBeVisible();
    await user.type(await screen.findByLabelText('Password'), 'my-passphrase');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));

    expect(reauthBody).toEqual({ password: 'my-passphrase' });
    expect(
      await screen.findByRole('img', { name: 'QR code for an authenticator app' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Confirm it’s you' })).not.toBeInTheDocument();
  });

  it('mails a code to a passwordless account and confirms with it (UL-484)', async () => {
    let reauthenticated = false;
    let reauthBody: unknown;
    let codesSent = 0;
    server.use(
      http.get('*/api/auth/two-factor', () =>
        HttpResponse.json({ enabled: false, recoveryCodesRemaining: 0 }),
      ),
      http.get('*/api/auth/reauth', () =>
        HttpResponse.json({ method: 'email_code', expiresAt: null }),
      ),
      http.post('*/api/auth/reauth/code', () => {
        codesSent += 1;
        return HttpResponse.json({ expiresAt: '2026-12-11T12:10:00.000Z', resendAfterSeconds: 60 });
      }),
      http.post('*/api/auth/reauth', async ({ request }) => {
        reauthBody = await request.json();
        reauthenticated = true;
        return HttpResponse.json({ method: 'email_code', expiresAt: '2026-12-11T12:10:00.000Z' });
      }),
      http.post('*/api/auth/two-factor/setup', () =>
        reauthenticated
          ? HttpResponse.json({ secret, otpauthUrl })
          : HttpResponse.json(
              {
                statusCode: 403,
                code: 'auth.reauth_required',
                message: 'Confirm it is you to continue',
                error: 'Forbidden',
              },
              { status: 403 },
            ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<SecuritySettingsPage />, { locale: 'en' });

    await user.click(
      await screen.findByRole('button', { name: 'Enable two-factor authentication' }),
    );
    await user.click(screen.getByRole('button', { name: 'I have an app' }));
    await user.click(await screen.findByRole('button', { name: 'Email me a code' }));
    expect(codesSent).toBe(1);
    await user.type(await screen.findByLabelText('Code from the email'), '654321');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));

    expect(reauthBody).toEqual({ code: '654321' });
    expect(
      await screen.findByRole('img', { name: 'QR code for an authenticator app' }),
    ).toBeInTheDocument();
  });

  it('keeps the wizard open while the confirmation is pending so the recovery codes are not lost', async () => {
    let answer: (() => void) | undefined;
    server.use(
      http.get('*/api/auth/two-factor', () =>
        HttpResponse.json({ enabled: false, recoveryCodesRemaining: 0 }),
      ),
      http.post('*/api/auth/two-factor/setup', () => HttpResponse.json({ secret, otpauthUrl })),
      http.post(
        '*/api/auth/two-factor/confirm',
        () =>
          new Promise<Response>((resolve) => {
            answer = () => {
              resolve(HttpResponse.json({ recoveryCodes: ['AAAA-BBBB'] }));
            };
          }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<SecuritySettingsPage />, { locale: 'en' });

    await user.click(
      await screen.findByRole('button', { name: 'Enable two-factor authentication' }),
    );
    await user.click(screen.getByRole('button', { name: 'I have an app' }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.type(screen.getByLabelText('Authentication code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(answer).toBeDefined();
    });

    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(screen.getByText('Check the connection')).toBeVisible();

    answer?.();
    expect(await screen.findByText('AAAA-BBBB')).toBeVisible();
  });

  it('forgets "Copied" when setup restarts with a new key', async () => {
    const secrets = [secret, 'BCDEFGHIJKLMNOPQRSTUVWXYZ2345672'];
    server.use(
      http.get('*/api/auth/two-factor', () =>
        HttpResponse.json({ enabled: false, recoveryCodesRemaining: 0 }),
      ),
      http.post('*/api/auth/two-factor/setup', () =>
        HttpResponse.json({ secret: secrets.shift(), otpauthUrl }),
      ),
    );
    // user-event installs its own clipboard stub in setup().
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText');
    renderWithApi(<SecuritySettingsPage />, { locale: 'en' });

    await user.click(
      await screen.findByRole('button', { name: 'Enable two-factor authentication' }),
    );
    await user.click(screen.getByRole('button', { name: 'I have an app' }));
    await user.click(screen.getAllByRole('button', { name: 'Copy key' })[0]!);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(secret);
    expect(await screen.findAllByRole('button', { name: 'Copied' })).not.toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Back' }));
    await user.click(screen.getByRole('button', { name: 'I have an app' }));
    expect(await screen.findAllByRole('button', { name: 'Copy key' })).not.toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Copied' })).not.toBeInTheDocument();
  });

  it('requires password and a code to disable two-factor authentication', async () => {
    let body: unknown;
    server.use(
      http.get('*/api/auth/two-factor', () =>
        HttpResponse.json({ enabled: true, recoveryCodesRemaining: 7 }),
      ),
      http.post('*/api/auth/two-factor/disable', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({});
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<SecuritySettingsPage />, { locale: 'en' });

    await user.click(await screen.findByRole('button', { name: 'Disable' }));
    await user.type(screen.getByLabelText('Password'), 'correct-password');
    await user.type(screen.getByLabelText('Authentication code'), 'AAAA-BBBB');
    await user.click(screen.getByRole('button', { name: 'Disable' }));

    await waitFor(() => {
      expect(body).toEqual({ password: 'correct-password', code: 'AAAA-BBBB' });
    });
  });

  it('shows a wrong password after one request, without refreshing the session', async () => {
    let attempts = 0;
    const refresh = vi.fn().mockResolvedValue('refreshed');
    setAccessTokenProvider(() => 'current-token');
    setRefreshHandler(refresh);
    server.use(
      http.get('*/api/auth/two-factor', () =>
        HttpResponse.json({ enabled: true, recoveryCodesRemaining: 7 }),
      ),
      http.post('*/api/auth/two-factor/disable', () => {
        attempts += 1;
        return HttpResponse.json(
          {
            statusCode: 403,
            code: 'auth.invalid_credentials',
            message: 'Invalid email or password',
            error: 'Forbidden',
          },
          { status: 403 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<SecuritySettingsPage />, { locale: 'en' });

    await user.click(await screen.findByRole('button', { name: 'Disable' }));
    await user.type(screen.getByLabelText('Password'), 'wrong-password');
    await user.type(screen.getByLabelText('Authentication code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Disable' }));

    expect(await screen.findByText('Wrong email or password')).toBeVisible();
    expect(attempts).toBe(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('shows a wrong setup code after one request, without refreshing the session', async () => {
    let attempts = 0;
    const refresh = vi.fn().mockResolvedValue('refreshed');
    setAccessTokenProvider(() => 'current-token');
    setRefreshHandler(refresh);
    server.use(
      http.get('*/api/auth/two-factor', () =>
        HttpResponse.json({ enabled: false, recoveryCodesRemaining: 0 }),
      ),
      http.post('*/api/auth/two-factor/setup', () => HttpResponse.json({ secret, otpauthUrl })),
      http.post('*/api/auth/two-factor/confirm', () => {
        attempts += 1;
        return HttpResponse.json(
          {
            statusCode: 403,
            code: 'auth.two_factor_invalid',
            message: 'Invalid authentication code',
            error: 'Forbidden',
          },
          { status: 403 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<SecuritySettingsPage />, { locale: 'en' });

    await user.click(
      await screen.findByRole('button', { name: 'Enable two-factor authentication' }),
    );
    await user.click(screen.getByRole('button', { name: 'I have an app' }));
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.type(screen.getByLabelText('Authentication code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));

    expect(
      await screen.findByText('The authentication code is wrong or was already used.'),
    ).toBeVisible();
    expect(attempts).toBe(1);
    expect(refresh).not.toHaveBeenCalled();
  });
});
