import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { VERIFICATION_CONTINUATION_KEY } from '@/shared/config';
import { renderWithApi } from '@/shared/lib/testing';
import { VerifyLinkCard } from './verify-link-card';

const push = vi.fn();
const requestNew = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));

const confirmButton = () => screen.getByRole('button', { name: 'Подтвердить' });

async function pressConfirm(user: ReturnType<typeof userEvent.setup>) {
  await user.click(confirmButton());
}

describe('VerifyLinkCard', () => {
  beforeEach(() => {
    push.mockClear();
    requestNew.mockClear();
    localStorage.removeItem(VERIFICATION_CONTINUATION_KEY);
  });

  it('spends nothing until the button is pressed', async () => {
    let calls = 0;
    server.use(
      http.post('*/api/auth/verify-email', () => {
        calls += 1;
        return HttpResponse.json({ status: 'confirmed' });
      }),
    );
    renderWithApi(<VerifyLinkCard token="link-token" onRequestNew={requestNew} />, {
      locale: 'ru',
    });

    // The card is on screen for a scanner-long moment and still no request left.
    expect(await screen.findByRole('button', { name: 'Подтвердить' })).toBeVisible();
    expect(calls).toBe(0);
  });

  it('confirms the token on the press and offers to sign in', async () => {
    let posted: unknown;
    server.use(
      http.post('*/api/auth/verify-email', async ({ request }) => {
        posted = await request.json();
        return HttpResponse.json({ status: 'confirmed' });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<VerifyLinkCard token="link-token" onRequestNew={requestNew} />, {
      locale: 'ru',
    });

    await pressConfirm(user);

    expect(await screen.findByText('Email подтверждён')).toBeVisible();
    expect(posted).toEqual({ token: 'link-token' });

    await user.click(screen.getByRole('button', { name: 'Войти' }));
    expect(push).toHaveBeenCalledWith('/login/email');
  });

  it('passes the saved continuation to passwordless sign-in', async () => {
    server.use(
      http.post('*/api/auth/verify-email', () => HttpResponse.json({ status: 'confirmed' })),
    );
    localStorage.setItem(VERIFICATION_CONTINUATION_KEY, '/invite/example-token');
    const user = userEvent.setup();
    renderWithApi(<VerifyLinkCard token="link-token" onRequestNew={requestNew} />, {
      locale: 'ru',
    });

    await pressConfirm(user);
    await user.click(await screen.findByRole('button', { name: 'Войти' }));

    expect(push).toHaveBeenCalledWith('/login/email?next=%2Finvite%2Fexample-token');
  });

  it('reads a second open of the same link as already used', async () => {
    // 'valid' is consumed on the first confirm in the mock; a remount asks again and gets the 409.
    const user = userEvent.setup();
    renderWithApi(<VerifyLinkCard token="valid" onRequestNew={requestNew} />, { locale: 'ru' });
    await pressConfirm(user);
    await screen.findByText('Email подтверждён');

    renderWithApi(<VerifyLinkCard token="valid" onRequestNew={requestNew} />, { locale: 'ru' });
    await pressConfirm(user);
    expect(await screen.findByText('Ссылка уже использована')).toBeVisible();
  });

  it('shows the dead-link outcome for an expired token and offers a new letter', async () => {
    const user = userEvent.setup();
    renderWithApi(<VerifyLinkCard token="expired" onRequestNew={requestNew} />, { locale: 'ru' });

    await pressConfirm(user);

    expect(await screen.findByText('Ссылка недействительна')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Запросить новую ссылку' }));
    // The parent swaps in the resend screen; a push to the same route would change nothing.
    expect(requestNew).toHaveBeenCalledOnce();
    expect(push).not.toHaveBeenCalled();
  });

  it('treats an unknown token as a dead link', async () => {
    const user = userEvent.setup();
    renderWithApi(<VerifyLinkCard token="no-such-token" onRequestNew={requestNew} />, {
      locale: 'ru',
    });

    await pressConfirm(user);

    expect(await screen.findByText('Ссылка недействительна')).toBeVisible();
  });

  it('offers a retry after a network failure and confirms on the second try', async () => {
    let calls = 0;
    server.use(
      http.post('*/api/auth/verify-email', () => {
        calls += 1;
        return calls === 1 ? HttpResponse.error() : HttpResponse.json({ status: 'confirmed' });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<VerifyLinkCard token="link-token" onRequestNew={requestNew} />, {
      locale: 'ru',
    });

    await pressConfirm(user);

    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent('Не удалось подтвердить email');
    expect(banner).toHaveTextContent('Проверьте подключение к сети');
    // A failed request does not spend the token: the same press is safe again.
    await pressConfirm(user);
    expect(await screen.findByText('Email подтверждён')).toBeVisible();
    expect(calls).toBe(2);
  });

  it('shows a server error message when the api answers with an error', async () => {
    server.use(
      http.post('*/api/auth/verify-email', () =>
        HttpResponse.json(
          { statusCode: 500, code: 'server.internal', message: 'Internal Server Error' },
          { status: 500 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<VerifyLinkCard token="link-token" onRequestNew={requestNew} />, {
      locale: 'ru',
    });

    await pressConfirm(user);

    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent('Не удалось подтвердить email');
  });
});
