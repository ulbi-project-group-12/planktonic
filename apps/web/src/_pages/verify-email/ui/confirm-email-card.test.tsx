import { StrictMode } from 'react';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureSessionHandlers,
  sessionStore,
  setAccessTokenProvider,
  setRefreshHandler,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { VERIFICATION_CONTINUATION_KEY } from '@/shared/config';
import { renderWithApi } from '@/shared/lib/testing';
import { ConfirmEmailCard } from './confirm-email-card';

const push = vi.fn();
const replace = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace }),
}));

/** The profile this screen exists for: signed in, address not confirmed yet. */
const unconfirmed = {
  id: '019a8f00-0000-7000-8000-000000000004',
  name: 'Ada',
  email: 'ada@example.com',
  tz: 'UTC',
  locale: null,
  emailVerified: false,
};

/** Answers the profile with `unconfirmed`, or with what `override` returns at request time. */
function profileHandler(override: () => Partial<typeof unconfirmed> = () => ({})) {
  return http.get('*/api/auth/me', () => HttpResponse.json({ ...unconfirmed, ...override() }));
}

const resendButton = () => screen.getByRole('button', { name: 'Отправить ещё раз' });

// The wiring signIn sets up: the screen reads the session to tell a guest from a signed-in user.
function signInAs(accessToken: string) {
  setAccessTokenProvider(
    () => sessionStore.getState().accessToken,
    () => {
      sessionStore.setState({ accessToken: undefined });
    },
  );
  sessionStore.setState({ accessToken, restoreStatus: 'done' });
}

/** A visitor whose silent restore already ran and found no session. */
function asGuest() {
  sessionStore.setState({ accessToken: undefined, restoreStatus: 'done' });
}

async function renderSignedIn() {
  server.use(profileHandler());
  signInAs('test-access-token');
  renderWithApi(<ConfirmEmailCard />, { locale: 'ru' });
  // The resend UI appears once the profile answers with the address.
  await screen.findByText('ada@example.com');
}

describe('ConfirmEmailCard', () => {
  beforeEach(() => {
    push.mockClear();
    replace.mockClear();
    localStorage.removeItem(VERIFICATION_CONTINUATION_KEY);
  });

  afterEach(() => {
    sessionStore.setState({ accessToken: undefined, signedOut: false, restoreStatus: 'done' });
    setAccessTokenProvider(undefined);
    setRefreshHandler(undefined);
  });

  it('shows the email the account is registered with', async () => {
    await renderSignedIn();

    expect(screen.getByText('Подтвердите email')).toBeVisible();
    expect(screen.getByText('ada@example.com')).toBeVisible();
    expect(resendButton()).toBeEnabled();
    expect(screen.getByText(/Проверьте папку «Спам»/)).toBeVisible();
  });

  it('resends once and locks the button for the pause the api reports', async () => {
    let calls = 0;
    server.use(
      http.post('*/api/auth/verify-email/resend', () => {
        calls += 1;
        return HttpResponse.json({ resendAfterSeconds: 30 });
      }),
    );
    const user = userEvent.setup();
    await renderSignedIn();

    await user.click(resendButton());

    expect(calls).toBe(1);
    expect(resendButton()).toBeDisabled();
    expect(screen.getByText('Можно отправить повторно через 30 с')).toBeVisible();
    // A press on the locked button does not send again.
    await user.click(resendButton());
    expect(calls).toBe(1);
  });

  it('takes the wait from a 429 the api answers with', async () => {
    server.use(
      http.post('*/api/auth/verify-email/resend', () =>
        HttpResponse.json(
          { statusCode: 429, message: 'Too many requests', retryAfterSeconds: 45 },
          { status: 429 },
        ),
      ),
    );
    const user = userEvent.setup();
    await renderSignedIn();

    await user.click(resendButton());

    expect(await screen.findByText('Можно отправить повторно через 45 с')).toBeVisible();
    expect(resendButton()).toBeDisabled();
  });

  it('unlocks the button when the wait ends', async () => {
    // A one-second pause keeps the check on real timers: the countdown chains timeouts through
    // an effect, and a tick scheduled before useFakeTimers() would stay out of fake time anyway.
    server.use(
      http.post('*/api/auth/verify-email/resend', () =>
        HttpResponse.json({ resendAfterSeconds: 1 }),
      ),
    );
    const user = userEvent.setup();
    await renderSignedIn();

    await user.click(resendButton());
    expect(resendButton()).toBeDisabled();
    expect(screen.getByText('Можно отправить повторно через 1 с')).toBeVisible();

    // The tick lands around 1 s — right at the default waitFor timeout.
    await waitFor(
      () => {
        expect(resendButton()).toBeEnabled();
      },
      { timeout: 3000 },
    );
    expect(screen.getByText(/Проверьте папку «Спам»/)).toBeVisible();
  });

  it('unlocks at once when the tab comes back after the pause has ended', async () => {
    server.use(
      http.post('*/api/auth/verify-email/resend', () =>
        HttpResponse.json({ resendAfterSeconds: 30 }),
      ),
    );
    const user = userEvent.setup();
    await renderSignedIn();
    await user.click(resendButton());
    expect(resendButton()).toBeDisabled();

    // A background tab does not run the ticks: the clock moves on, the countdown does not.
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try {
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(resendButton()).toBeEnabled();
      expect(screen.getByText(/Проверьте папку «Спам»/)).toBeVisible();
    } finally {
      now.mockRestore();
    }
  });

  it('shows a banner when the api answers with an error', async () => {
    server.use(
      http.post('*/api/auth/verify-email/resend', () =>
        HttpResponse.json({ statusCode: 500, message: 'Internal server error' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    await renderSignedIn();

    await user.click(resendButton());

    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent('Не удалось отправить письмо');
    expect(banner).toHaveTextContent('Сервер ответил ошибкой');
    // A failed try does not lock the button.
    expect(resendButton()).toBeEnabled();
  });

  it('shows a banner on a network error', async () => {
    server.use(http.post('*/api/auth/verify-email/resend', () => HttpResponse.error()));
    const user = userEvent.setup();
    await renderSignedIn();

    await user.click(resendButton());

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Проверьте подключение к сети и попробуйте ещё раз.',
    );
  });

  it('asks a visitor without a session to sign in and does not ask the api who they are', async () => {
    let asked = false;
    server.use(
      http.get('*/api/auth/me', () => {
        asked = true;
        return HttpResponse.json({ id: 'u', name: 'Ada', email: 'ada@example.com' });
      }),
    );
    asGuest();
    renderWithApi(<ConfirmEmailCard />, { locale: 'ru' });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Войти' }));

    // Signing in leads back to this screen, where the resend button is.
    expect(push).toHaveBeenCalledWith('/login/email');
    expect(screen.queryByRole('button', { name: 'Отправить ещё раз' })).not.toBeInTheDocument();
    expect(screen.queryByText('ada@example.com')).not.toBeInTheDocument();
    expect(asked).toBe(false);
  });

  it('asks to sign in again when the api no longer accepts the session', async () => {
    server.use(
      http.get('*/api/auth/me', () =>
        HttpResponse.json({ statusCode: 401, message: 'Unauthorized' }, { status: 401 }),
      ),
    );
    signInAs('expired-access-token');
    renderWithApi(<ConfirmEmailCard />, { locale: 'ru' });

    expect(await screen.findByRole('button', { name: 'Войти' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Отправить ещё раз' })).not.toBeInTheDocument();
  });

  it('restores the session silently after a reload instead of asking to sign in', async () => {
    ensureSessionHandlers();
    sessionStore.setState({ accessToken: undefined, restoreStatus: 'idle' });
    let authorization: string | null = null;
    server.use(
      http.post('*/api/auth/refresh', () => HttpResponse.json({ accessToken: 'restored-token' })),
      http.get('*/api/auth/me', ({ request }) => {
        authorization = request.headers.get('authorization');
        return HttpResponse.json(unconfirmed);
      }),
    );
    renderWithApi(<ConfirmEmailCard />, { locale: 'ru' });

    expect(await screen.findByText('ada@example.com')).toBeVisible();
    expect(authorization).toBe('Bearer restored-token');
    expect(screen.queryByRole('button', { name: 'Войти' })).not.toBeInTheDocument();
  });

  it('carries the saved continuation through passwordless sign-in', async () => {
    asGuest();
    localStorage.setItem(VERIFICATION_CONTINUATION_KEY, '/invite/example-token');
    renderWithApi(<ConfirmEmailCard />, { locale: 'ru' });

    await userEvent.setup().click(screen.getByRole('button', { name: 'Войти' }));

    expect(push).toHaveBeenCalledWith('/login/email?next=%2Finvite%2Fexample-token');
  });

  it('continues where the account was going once the profile reports a confirmed address', async () => {
    localStorage.setItem(VERIFICATION_CONTINUATION_KEY, '/invite/example-token');
    server.use(profileHandler(() => ({ emailVerified: true })));
    signInAs('fresh-access-token');
    renderWithApi(<ConfirmEmailCard />, { locale: 'ru' });

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith('/invite/example-token');
    });
    expect(localStorage.getItem(VERIFICATION_CONTINUATION_KEY)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Отправить ещё раз' })).not.toBeInTheDocument();
  });

  it('keeps the continuation destination when StrictMode replays the mount effect', async () => {
    localStorage.setItem(VERIFICATION_CONTINUATION_KEY, '/invite/example-token');
    server.use(profileHandler(() => ({ emailVerified: true })));
    signInAs('fresh-access-token');
    renderWithApi(
      <StrictMode>
        <ConfirmEmailCard />
      </StrictMode>,
      { locale: 'ru' },
    );

    await waitFor(() => {
      expect(replace).toHaveBeenCalled();
    });
    // The first effect pass consumes the continuation; a replayed pass must not reroute to the
    // default landing.
    expect(replace).not.toHaveBeenCalledWith('/workspaces');
    expect(replace).toHaveBeenCalledWith('/invite/example-token');
  });

  it('offers a retry when the profile fails to load', async () => {
    server.use(
      http.get('*/api/auth/me', () =>
        HttpResponse.json({ statusCode: 500, message: 'Internal server error' }, { status: 500 }),
      ),
    );
    signInAs('test-access-token');
    renderWithApi(<ConfirmEmailCard />, { locale: 'ru' });

    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent('Не удалось загрузить профиль');
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeVisible();
  });
});

describe('ConfirmEmailCard in English', () => {
  afterEach(() => {
    sessionStore.setState({ accessToken: undefined, signedOut: false, restoreStatus: 'done' });
    setAccessTokenProvider(undefined);
  });

  it('shows the address, the resend button and the spam hint in English', async () => {
    server.use(profileHandler());
    signInAs('test-access-token');
    renderWithApi(<ConfirmEmailCard />, { locale: 'en' });

    expect(await screen.findByText('ada@example.com')).toBeVisible();
    expect(screen.getByText('Confirm your email')).toBeVisible();
    expect(screen.getByText(/We sent an email to/)).toBeVisible();
    expect(screen.getByText('No email? Check your spam folder.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeVisible();

    server.use(
      http.post('*/api/auth/verify-email/resend', () =>
        HttpResponse.json({ resendAfterSeconds: 30 }),
      ),
    );
    await userEvent.setup().click(screen.getByRole('button', { name: 'Resend email' }));
    expect(await screen.findByText('You can resend in 30 s')).toBeVisible();
  });

  it('asks a guest to sign in, in English', () => {
    asGuest();
    renderWithApi(<ConfirmEmailCard />, { locale: 'en' });
    expect(screen.getByText('Sign in to resend the email')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeVisible();
  });
});
