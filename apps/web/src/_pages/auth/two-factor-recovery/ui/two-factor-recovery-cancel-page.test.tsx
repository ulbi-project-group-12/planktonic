import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { TwoFactorRecoveryCancelPage } from './two-factor-recovery-cancel-page';

const TOKEN = 'Abc_def-ghi'.padEnd(43, 'x');

function openLink(hash: string) {
  window.history.replaceState(null, '', `/login/two-factor/recovery/cancel${hash}`);
}

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('TwoFactorRecoveryCancelPage', () => {
  it('keeps the fragment in the address and spends the token only on the button', async () => {
    const cancelRecovery = vi.fn(async ({ request }: { request: Request }) => {
      expect(await request.json()).toEqual({ token: TOKEN });
      return HttpResponse.json({ outcome: 'cancelled' });
    });
    server.use(http.post('*/api/auth/login/two-factor/recovery/cancel', cancelRecovery));
    openLink(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<TwoFactorRecoveryCancelPage />);

    const button = await screen.findByRole('button', { name: 'Cancel recovery' });
    expect(window.location.hash).toBe(`#${TOKEN}`);
    expect(cancelRecovery).not.toHaveBeenCalled();

    await user.click(button);
    expect(await screen.findByRole('heading', { name: 'Recovery cancelled' })).toBeVisible();
    expect(cancelRecovery).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toBe(`#${TOKEN}`);
  });

  it('explains an incomplete link without calling the api', async () => {
    const cancelRecovery = vi.fn(() => HttpResponse.json({ outcome: 'cancelled' }));
    server.use(http.post('*/api/auth/login/two-factor/recovery/cancel', cancelRecovery));
    openLink('');
    renderWithApi(<TwoFactorRecoveryCancelPage />);

    expect(
      await screen.findByRole('heading', { name: 'The cancellation link is incomplete' }),
    ).toBeVisible();
    expect(cancelRecovery).not.toHaveBeenCalled();
  });
});
