import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { TwoFactorRecoveryCancelPage } from './two-factor-recovery-cancel-page';

const TOKEN = 'Abc_def-ghi'.padEnd(43, 'x');
const NEW_TOKEN = 'Zyx_wvu-tsr'.padEnd(43, 'y');

function openLink(hash: string) {
  window.history.replaceState(null, '', `/login/two-factor/recovery/cancel${hash}`);
}

function navigateHash(hash: string) {
  openLink(hash);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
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

  it('resets outcome and sends the new token when the fragment changes in the same tab', async () => {
    const cancelRecovery = vi.fn(async ({ request }: { request: Request }) => {
      const { token } = (await request.json()) as { token: string };
      return HttpResponse.json({ outcome: token === TOKEN ? 'superseded' : 'cancelled' });
    });
    server.use(http.post('*/api/auth/login/two-factor/recovery/cancel', cancelRecovery));
    openLink(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<TwoFactorRecoveryCancelPage />);

    await user.click(await screen.findByRole('button', { name: 'Cancel recovery' }));
    expect(await screen.findByRole('heading', { name: 'This link was replaced' })).toBeVisible();

    navigateHash(`#${NEW_TOKEN}`);
    const button = await screen.findByRole('button', { name: 'Cancel recovery' });
    expect(button).toBeEnabled();

    await user.click(button);
    expect(await screen.findByRole('heading', { name: 'Recovery cancelled' })).toBeVisible();
    expect(cancelRecovery).toHaveBeenCalledTimes(2);
  });

  it('ignores an in-flight response for an older token after the fragment changes', async () => {
    let resolveOld!: (value: Response) => void;
    const oldPending = new Promise<Response>((resolve) => {
      resolveOld = resolve;
    });
    const cancelRecovery = vi.fn(async ({ request }: { request: Request }) => {
      const { token } = (await request.json()) as { token: string };
      if (token === TOKEN) return oldPending;
      return HttpResponse.json({ outcome: 'cancelled' });
    });
    server.use(http.post('*/api/auth/login/two-factor/recovery/cancel', cancelRecovery));
    openLink(`#${TOKEN}`);
    const user = userEvent.setup();
    renderWithApi(<TwoFactorRecoveryCancelPage />);

    await user.click(await screen.findByRole('button', { name: 'Cancel recovery' }));
    navigateHash(`#${NEW_TOKEN}`);

    resolveOld(HttpResponse.json({ outcome: 'superseded' }));
    const button = await screen.findByRole('button', { name: 'Cancel recovery' });
    expect(button).toBeEnabled();
    expect(screen.queryByRole('heading', { name: 'This link was replaced' })).toBeNull();
  });
});
