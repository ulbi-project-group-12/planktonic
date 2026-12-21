import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { renderToString } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionStore, setAccessTokenProvider } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { IntlTestProvider, renderWithApi } from '@/shared/lib/testing';
import { isPasskeyCancel } from '../model/passkey-sign-in';
import { PasskeySignInButton } from './passkey-sign-in-button';

const browser = vi.hoisted(() => ({
  startAuthentication: vi.fn(),
  browserSupportsWebAuthn: vi.fn(() => true),
}));
vi.mock('@simplewebauthn/browser', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@simplewebauthn/browser')>()),
  startAuthentication: browser.startAuthentication,
  browserSupportsWebAuthn: browser.browserSupportsWebAuthn,
}));

const OPTIONS = { challenge: 'Y2hhbGxlbmdl', rpId: 'example.com', userVerification: 'required' };
const CREDENTIAL = {
  id: 'cred',
  rawId: 'cred',
  type: 'public-key',
  response: {
    clientDataJSON: 'e30',
    authenticatorData: 'e30',
    signature: 'e30',
    userHandle: 'dXNlcg',
  },
  clientExtensionResults: {},
};

describe('PasskeySignInButton', () => {
  beforeEach(() => {
    browser.startAuthentication.mockReset();
    browser.browserSupportsWebAuthn.mockReturnValue(true);
    sessionStore.setState({ accessToken: undefined });
    setAccessTokenProvider(undefined);
    server.use(
      http.post('*/api/auth/login/passkey/options', () => HttpResponse.json({ options: OPTIONS })),
    );
  });

  it('holds its place, disabled, in the server render: appearing later moves the page', () => {
    const element = document.createElement('div');
    element.innerHTML = renderToString(
      <IntlTestProvider>
        <PasskeySignInButton onSignedIn={vi.fn()} onError={vi.fn()} />
      </IntlTestProvider>,
    );

    const button = element.querySelector('button');
    expect(button).toHaveTextContent('Sign in with a passkey');
    expect(button).toBeDisabled();
  });

  it('is not offered by a browser without WebAuthn, but keeps its place', () => {
    browser.browserSupportsWebAuthn.mockReturnValue(false);
    const { container } = renderWithApi(
      <PasskeySignInButton onSignedIn={vi.fn()} onError={vi.fn()} />,
    );

    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(container.firstElementChild).toHaveClass('invisible');
  });

  it('signs in with the browser’s passkey and starts the session', async () => {
    let sent: unknown;
    server.use(
      http.post('*/api/auth/login/passkey', async ({ request }) => {
        sent = await request.json();
        return HttpResponse.json({ accessToken: 'passkey-token' });
      }),
    );
    browser.startAuthentication.mockResolvedValue(CREDENTIAL);
    const onSignedIn = vi.fn();
    const user = userEvent.setup();
    renderWithApi(<PasskeySignInButton onSignedIn={onSignedIn} onError={vi.fn()} />, {
      locale: 'en',
    });

    await user.click(screen.getByRole('button', { name: 'Sign in with a passkey' }));

    await waitFor(() => {
      expect(onSignedIn).toHaveBeenCalledTimes(1);
    });
    expect(browser.startAuthentication).toHaveBeenCalledWith({
      optionsJSON: OPTIONS,
      useBrowserAutofill: false,
    });
    expect(sent).toEqual({ credential: CREDENTIAL });
    expect(sessionStore.getState().accessToken).toBe('passkey-token');
  });

  it('shows a closed prompt as a quiet line, not an error', async () => {
    browser.startAuthentication.mockRejectedValue(
      Object.assign(new Error('closed'), { name: 'NotAllowedError' }),
    );
    const onError = vi.fn();
    const onSettled = vi.fn();
    const onStart = vi.fn();
    const user = userEvent.setup();
    renderWithApi(
      <PasskeySignInButton
        onSignedIn={vi.fn()}
        onError={onError}
        onStart={onStart}
        onSettled={onSettled}
      />,
      { locale: 'en' },
    );

    await user.click(screen.getByRole('button', { name: 'Sign in with a passkey' }));

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(/cancelled/);
    });
    expect(onError).not.toHaveBeenCalled();
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('hands a refused passkey to the form', async () => {
    server.use(
      http.post('*/api/auth/login/passkey', () =>
        HttpResponse.json({ code: 'auth.passkey_invalid' }, { status: 401 }),
      ),
    );
    browser.startAuthentication.mockResolvedValue(CREDENTIAL);
    const onError = vi.fn();
    const user = userEvent.setup();
    renderWithApi(<PasskeySignInButton onSignedIn={vi.fn()} onError={onError} />, {
      locale: 'en',
    });

    await user.click(screen.getByRole('button', { name: 'Sign in with a passkey' }));

    await waitFor(() => {
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ status: 401 }), 'sign_in');
    });
    expect(sessionStore.getState().accessToken).toBeUndefined();
  });

  it('reports a failed ceremony with its stage, not as a network error', async () => {
    const failure = Object.assign(new Error('bad rp id'), { name: 'SecurityError' });
    browser.startAuthentication.mockRejectedValue(failure);
    const onError = vi.fn();
    const user = userEvent.setup();
    renderWithApi(<PasskeySignInButton onSignedIn={vi.fn()} onError={onError} />, {
      locale: 'en',
    });

    await user.click(screen.getByRole('button', { name: 'Sign in with a passkey' }));

    await waitFor(() => {
      expect(onError).toHaveBeenCalledWith(failure, 'ceremony');
    });
  });

  it('renders nothing without WebAuthn', () => {
    browser.browserSupportsWebAuthn.mockReturnValue(false);
    renderWithApi(<PasskeySignInButton onSignedIn={vi.fn()} onError={vi.fn()} />, {
      locale: 'en',
    });
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});

describe('isPasskeyCancel', () => {
  it('knows a closed prompt and an aborted ceremony, nothing else', () => {
    const named = (name: string) => Object.assign(new Error(name), { name });
    expect(isPasskeyCancel(named('NotAllowedError'))).toBe(true);
    expect(isPasskeyCancel(named('AbortError'))).toBe(true);
    expect(isPasskeyCancel(named('InvalidStateError'))).toBe(false);
    expect(isPasskeyCancel('nope')).toBe(false);
  });
});
