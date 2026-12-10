import { act, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionStore, setAccessTokenProvider } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import type { GoogleAccountsId, GsiCredentialResponse } from '../model/google-identity';
import { GoogleSignIn } from './google-sign-in';

const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));

const NONCE = 'n'.repeat(43);
const CLIENT_ID = 'web-client.apps.googleusercontent.com';

let callback: ((response: GsiCredentialResponse) => void) | undefined;
const gis = {
  initialize: vi.fn<GoogleAccountsId['initialize']>((config) => {
    callback = config.callback;
  }),
  renderButton: vi.fn<GoogleAccountsId['renderButton']>((parent) => {
    const button = document.createElement('button');
    button.textContent = 'Google';
    parent.append(button);
  }),
  cancel: vi.fn(),
};

let nonces = 0;
beforeEach(() => {
  push.mockReset();
  // A session left by an earlier test would send its token and take the refresh path on a 401.
  sessionStore.setState({ accessToken: undefined });
  setAccessTokenProvider(undefined);
  callback = undefined;
  nonces = 0;
  gis.initialize.mockClear();
  gis.renderButton.mockClear();
  window.google = { accounts: { id: gis } };
  server.use(
    http.post('*/api/auth/google/nonce', () => {
      nonces += 1;
      return HttpResponse.json({ nonce: NONCE, webClientId: CLIENT_ID });
    }),
  );
});

afterEach(() => {
  delete window.google;
});

async function signInWith(credential: string) {
  await waitFor(() => {
    expect(callback).toBeDefined();
  });
  await act(async () => {
    callback?.({ credential });
    await Promise.resolve();
  });
}

describe('GoogleSignIn', () => {
  it('renders Google’s button with the api nonce and client id', async () => {
    renderWithApi(<GoogleSignIn mode="signup" />, { locale: 'en' });

    await waitFor(() => {
      expect(gis.renderButton).toHaveBeenCalled();
    });
    expect(gis.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ client_id: CLIENT_ID, nonce: NONCE }),
    );
    expect(gis.renderButton.mock.calls[0]?.[1]).toMatchObject({ text: 'signup_with' });
    expect(
      screen.getByText('By continuing with Google, you accept the terms of use'),
    ).toBeInTheDocument();
  });

  it('sends the ID token and moves on to the return address', async () => {
    let sent: unknown;
    server.use(
      http.post('*/api/auth/google', async ({ request }) => {
        sent = await request.json();
        return HttpResponse.json({ accessToken: 'access' });
      }),
    );
    renderWithApi(<GoogleSignIn next="/invite/abc" mode="signin" />, { locale: 'en' });

    await signInWith('id.token.jwt');

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/invite/abc');
    });
    expect(sent).toEqual({ idToken: 'id.token.jwt' });
  });

  it('asks for the second factor like the password sign-in', async () => {
    server.use(
      http.post('*/api/auth/google', () =>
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
    renderWithApi(<GoogleSignIn mode="signin" />, { locale: 'en' });

    await signInWith('id.token.jwt');

    expect(await screen.findByLabelText(/Authentication code/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back to sign-in options' })).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });

  it('explains a refusal and prepares a new nonce for the next try', async () => {
    server.use(
      http.post('*/api/auth/google', () =>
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
    renderWithApi(<GoogleSignIn mode="signin" />, { locale: 'en' });

    await signInWith('id.token.jwt');

    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t sign in with Google');
    await waitFor(() => {
      expect(nonces).toBe(2);
    });
  });

  it('renders nothing when the server has no Google sign-in', async () => {
    server.use(
      http.post('*/api/auth/google/nonce', () =>
        HttpResponse.json(
          { statusCode: 503, code: 'auth.external_unavailable', message: 'x', error: 'x' },
          { status: 503 },
        ),
      ),
    );
    const { container } = renderWithApi(<GoogleSignIn mode="signin" />, { locale: 'en' });

    await waitFor(() => {
      expect(container).toBeEmptyDOMElement();
    });
    expect(gis.initialize).not.toHaveBeenCalled();
  });
});
