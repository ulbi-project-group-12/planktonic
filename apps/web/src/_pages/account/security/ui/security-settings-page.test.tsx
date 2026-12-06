import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { SecuritySettingsPage } from './security-settings-page';

vi.mock('qrcode', () => ({
  toCanvas: vi.fn().mockResolvedValue(undefined),
}));

const secret = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const otpauthUrl = `otpauth://totp/product:ada@example.com?secret=${secret}&issuer=product`;

describe('SecuritySettingsPage', () => {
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
});
