import { type ReactNode, useState } from 'react';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionStore, setAccessTokenProvider } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import type { GoogleAccountsId, GsiCredentialResponse } from '../model/google-identity';
import { resetGoogleNonceCache } from '../model/google-nonce';
import { type TwoFactorStep, TwoFactorStepProvider } from '@/shared/lib';
import { GoogleSignIn } from './google-sign-in';

/** Stands in for the page's code form: a feature does not import another feature (FSD). */
function TwoFactorStub({ ticket, onBack, backLabel }: TwoFactorStep) {
  return (
    <form data-ticket={ticket}>
      <label>
        Authentication code
        <input />
      </label>
      <button type="button" onClick={onBack}>
        {backLabel}
      </button>
    </form>
  );
}
const renderTwoFactor = (step: TwoFactorStep) => <TwoFactorStub {...step} />;

/** The two-factor-sign-in feature's scope, reduced to what the sign-in buttons rely on. */
function ScopeStub({ children }: { children: ReactNode }) {
  const [ticket, setTicket] = useState<string>();
  if (ticket) {
    return renderTwoFactor({
      ticket,
      onSignedIn: () => undefined,
      onBack: () => {
        setTicket(undefined);
      },
      backLabel: 'Back to sign-in options',
    });
  }
  return <TwoFactorStepProvider onTicket={setTicket}>{children}</TwoFactorStepProvider>;
}

const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));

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
const nonceFor = (n: number) => String(n).padStart(43, 'n');

beforeEach(() => {
  push.mockReset();
  // A session left by an earlier test would send its token with every request.
  sessionStore.setState({ accessToken: undefined });
  setAccessTokenProvider(undefined);
  resetGoogleNonceCache();
  callback = undefined;
  nonces = 0;
  gis.initialize.mockClear();
  gis.renderButton.mockClear();
  window.google = { accounts: { id: gis } };
  server.use(
    http.post('*/api/auth/google/nonce', () => {
      nonces += 1;
      return HttpResponse.json({ nonce: nonceFor(nonces), webClientId: CLIENT_ID });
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

function answerTwoFactorRequired() {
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
}

describe('GoogleSignIn', () => {
  it('renders Google’s button with the api nonce and client id', async () => {
    renderWithApi(<GoogleSignIn mode="signup" />, { locale: 'en' });

    await waitFor(() => {
      expect(gis.renderButton).toHaveBeenCalled();
    });
    expect(gis.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ client_id: CLIENT_ID, nonce: nonceFor(1) }),
    );
    expect(gis.renderButton.mock.calls[0]?.[1]).toMatchObject({ text: 'signup_with' });
    const terms = screen.getByRole('link', { name: 'terms of use' });
    expect(terms).toHaveAttribute('href', 'https://policies.google.com/terms');
    expect(terms).toHaveAttribute('target', '_blank');
    expect(terms).toHaveAttribute('rel', 'noopener noreferrer');
    expect(terms.parentElement).toHaveTextContent(
      'By continuing with Google, you accept the terms of use',
    );
  });

  it('reuses an unspent nonce on the next page instead of asking the api again', async () => {
    const first = renderWithApi(<GoogleSignIn mode="signin" />, { locale: 'en' });
    await waitFor(() => {
      expect(gis.renderButton).toHaveBeenCalledTimes(1);
    });
    first.unmount();

    renderWithApi(<GoogleSignIn mode="signup" />, { locale: 'en' });
    await waitFor(() => {
      expect(gis.renderButton).toHaveBeenCalledTimes(2);
    });
    expect(nonces).toBe(1);
    expect(gis.initialize).toHaveBeenLastCalledWith(
      expect.objectContaining({ nonce: nonceFor(1) }),
    );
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

  it('asks for the second factor in place of the block when used on its own', async () => {
    answerTwoFactorRequired();
    renderWithApi(<GoogleSignIn mode="signin" renderTwoFactor={renderTwoFactor} />, {
      locale: 'en',
    });

    await signInWith('id.token.jwt');

    expect(await screen.findByLabelText(/Authentication code/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back to sign-in options' })).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });

  it('inside a scope, swaps every sign-in method for the code form and back', async () => {
    const user = userEvent.setup();
    answerTwoFactorRequired();
    renderWithApi(
      <ScopeStub>
        <button type="button">Password sign-in</button>
        <GoogleSignIn mode="signin" />
      </ScopeStub>,
      { locale: 'en' },
    );

    await signInWith('id.token.jwt');

    expect(await screen.findByLabelText(/Authentication code/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Password sign-in' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Back to sign-in options' }));

    expect(screen.getByRole('button', { name: 'Password sign-in' })).toBeInTheDocument();
    // The first nonce went with the attempt: the button comes back with a new one.
    await waitFor(() => {
      expect(gis.initialize).toHaveBeenLastCalledWith(
        expect.objectContaining({ nonce: nonceFor(2) }),
      );
    });
  });

  it('explains a refusal and re-initializes the button with a new nonce', async () => {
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
      expect(gis.initialize).toHaveBeenLastCalledWith(
        expect.objectContaining({ nonce: nonceFor(2) }),
      );
    });
  });

  it('ignores a second credential while the first is on its way', async () => {
    let calls = 0;
    server.use(
      http.post('*/api/auth/google', async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return HttpResponse.json({ accessToken: 'access' });
      }),
    );
    renderWithApi(<GoogleSignIn next="/invite/abc" mode="signin" />, { locale: 'en' });

    await signInWith('first.token');
    await signInWith('second.token');

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/invite/abc');
    });
    expect(calls).toBe(1);
  });

  it('keeps the block with a retry when the nonce request fails for a passing reason', async () => {
    const user = userEvent.setup();
    server.use(
      http.post(
        '*/api/auth/google/nonce',
        () =>
          HttpResponse.json(
            {
              statusCode: 429,
              code: 'auth.too_many_external_requests',
              message: 'x',
              retryAfterSeconds: 30,
            },
            { status: 429 },
          ),
        { once: true },
      ),
    );
    renderWithApi(<GoogleSignIn mode="signin" />, { locale: 'en' });

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(gis.renderButton).toHaveBeenCalled();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('turns invisible, keeping its place, when the server has no Google sign-in', async () => {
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
      expect(container.firstElementChild).toHaveClass('invisible');
    });
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(gis.initialize).not.toHaveBeenCalled();
  });
});
