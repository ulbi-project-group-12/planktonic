import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionStore, setAccessTokenProvider } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { TwoFactorStepScope } from '@/features/two-factor-sign-in';
import type { AppleSignInConfig, AppleSignInSuccess } from '../model/apple-js';
import { resetAppleNonceCache } from '../model/apple-nonce';
import { AppleSignIn } from './apple-sign-in';

const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));

const SERVICES_ID = 'app.planktonic.web';
const REDIRECT = 'https://planktonic.app/login';
const SUCCESS: AppleSignInSuccess = {
  authorization: { code: 'c.apple-code', id_token: 'apple.id.token' },
  user: { email: 'x@privaterelay.appleid.com', name: { firstName: 'Grace', lastName: ' ' } },
};

const apple = {
  init: vi.fn<(config: AppleSignInConfig) => void>(),
  signIn: vi.fn<() => Promise<AppleSignInSuccess>>(),
};

let nonces = 0;
const nonceFor = (n: number) => String(n).padStart(43, 'n');
let sent: unknown[] = [];

beforeEach(() => {
  push.mockReset();
  sessionStore.setState({ accessToken: undefined });
  setAccessTokenProvider(undefined);
  resetAppleNonceCache();
  nonces = 0;
  sent = [];
  apple.init.mockReset();
  apple.signIn.mockReset().mockResolvedValue(SUCCESS);
  window.AppleID = { auth: apple };
  server.use(
    http.post('*/api/auth/apple/nonce', () => {
      nonces += 1;
      return HttpResponse.json({
        nonce: nonceFor(nonces),
        webClientId: SERVICES_ID,
        webRedirectUri: REDIRECT,
      });
    }),
    http.post('*/api/auth/apple', async ({ request }) => {
      sent.push(await request.json());
      return HttpResponse.json({ accessToken: 'access' });
    }),
  );
});

afterEach(() => {
  delete window.AppleID;
});

async function clickApple(name = /Sign in with Apple/) {
  const user = userEvent.setup();
  const button = await screen.findByRole('button', { name });
  await waitFor(() => {
    expect(button).toBeEnabled();
  });
  await user.click(button);
}

describe('AppleSignIn', () => {
  it('opens Apple’s popup with the api nonce, Services ID and return URL', async () => {
    renderWithApi(<AppleSignIn next="/invite/abc" mode="signin" />, { locale: 'en' });

    await clickApple();

    expect(apple.init).toHaveBeenCalledWith({
      clientId: SERVICES_ID,
      scope: 'name email',
      redirectURI: REDIRECT,
      nonce: nonceFor(1),
      usePopup: true,
    });
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/invite/abc');
    });
    // The empty family name is left out: the contract takes only real name parts.
    expect(sent).toEqual([
      {
        identityToken: 'apple.id.token',
        authorizationCode: 'c.apple-code',
        name: { givenName: 'Grace' },
      },
    ]);
  });

  it('labels the button for sign-up on the register page', async () => {
    renderWithApi(<AppleSignIn mode="signup" />, { locale: 'en' });
    expect(await screen.findByRole('button', { name: /Sign up with Apple/ })).toBeInTheDocument();
    expect(
      screen.getByText('By continuing with Apple, you accept the terms of use'),
    ).toBeInTheDocument();
  });

  it('stays quiet when the popup is closed, and keeps the unspent nonce', async () => {
    apple.signIn.mockRejectedValueOnce({ error: 'popup_closed_by_user' });
    renderWithApi(<AppleSignIn mode="signin" />, { locale: 'en' });

    await clickApple();
    await clickApple();

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(apple.init.mock.calls.map(([config]) => config.nonce)).toEqual([
      nonceFor(1),
      nonceFor(1),
    ]);
    expect(nonces).toBe(1);
  });

  it('explains a refusal and offers a fresh nonce for the next try', async () => {
    server.use(
      http.post('*/api/auth/apple', () =>
        HttpResponse.json(
          {
            statusCode: 403,
            code: 'auth.external_email_unverified',
            message: 'x',
            error: 'Forbidden',
          },
          { status: 403 },
        ),
      ),
    );
    renderWithApi(<AppleSignIn mode="signin" />, { locale: 'en' });

    await clickApple();

    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t sign in with Apple');
    await clickApple();
    expect(apple.init).toHaveBeenLastCalledWith(expect.objectContaining({ nonce: nonceFor(2) }));
  });

  it('inside a scope, swaps the sign-in methods for the code form', async () => {
    server.use(
      http.post('*/api/auth/apple', () =>
        HttpResponse.json(
          {
            statusCode: 401,
            code: 'auth.two_factor_required',
            message: 'Two-factor authentication required',
            error: 'Unauthorized',
            twoFactorTicket: 't'.repeat(43),
          },
          { status: 401 },
        ),
      ),
    );
    renderWithApi(
      <TwoFactorStepScope>
        <button type="button">Password sign-in</button>
        <AppleSignIn mode="signin" />
      </TwoFactorStepScope>,
      { locale: 'en' },
    );

    await clickApple();

    expect(await screen.findByLabelText(/Authentication code/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Password sign-in' })).not.toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });

  it('renders nothing when the server has no Sign in with Apple for the web', async () => {
    server.use(
      http.post('*/api/auth/apple/nonce', () =>
        HttpResponse.json({ nonce: nonceFor(1), webClientId: null, webRedirectUri: null }),
      ),
    );
    const { container } = renderWithApi(<AppleSignIn mode="signin" />, { locale: 'en' });

    await waitFor(() => {
      expect(container).toBeEmptyDOMElement();
    });
  });

  it('renders nothing when the api answers 503', async () => {
    server.use(
      http.post('*/api/auth/apple/nonce', () =>
        HttpResponse.json(
          { statusCode: 503, code: 'auth.external_unavailable', message: 'x', error: 'x' },
          { status: 503 },
        ),
      ),
    );
    const { container } = renderWithApi(<AppleSignIn mode="signin" />, { locale: 'en' });

    await waitFor(() => {
      expect(container).toBeEmptyDOMElement();
    });
  });
});
