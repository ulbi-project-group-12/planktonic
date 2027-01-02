import { type ReactNode, useState } from 'react';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRIVACY_POLICY_VERSION, TERMS_VERSION } from '@app/contracts';
import { sessionStore, setAccessTokenProvider } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { clearPendingInvite, savePendingInvite } from '@/shared/config';
import { renderWithApi } from '@/shared/lib/testing';
import { SIGN_IN_NONCE_MAX_AGE_MS, type TwoFactorStep, TwoFactorStepProvider } from '@/shared/lib';
import type { AppleSignInConfig, AppleSignInSuccess } from '../model/apple-js';
import { resetAppleNonceCache } from '../model/apple-nonce';
import { AppleSignIn, forgetAppleSharedName } from './apple-sign-in';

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

const SERVICES_ID = 'com.example.web';
// On the page's own origin: Apple answers the popup from there.
const REDIRECT = `${window.location.origin}/login`;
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
  forgetAppleSharedName();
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
  vi.useRealTimers();
  delete window.AppleID;
  document.querySelectorAll('script[src*="appleid"]').forEach((script) => {
    script.remove();
  });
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

  it('sends the consent the page asked for together with the token (UL-956)', async () => {
    const consent = { privacyPolicyVersion: PRIVACY_POLICY_VERSION, termsVersion: TERMS_VERSION };
    renderWithApi(<AppleSignIn mode="signup" consent={consent} />, { locale: 'en' });

    await clickApple(/Sign up with Apple/);

    await waitFor(() => {
      expect(sent).toEqual([expect.objectContaining({ identityToken: 'apple.id.token', consent })]);
    });
    // The step after the answer belongs to this test, not to the next one.
    await waitFor(() => {
      expect(push).toHaveBeenCalled();
    });
  });

  it('sends the invitation this browser keeps, on the sign-in page too (UL-962)', async () => {
    savePendingInvite('invite-token-0123456789');
    renderWithApi(<AppleSignIn mode="signin" />, { locale: 'en' });

    await clickApple();

    await waitFor(() => {
      expect(sent).toEqual([expect.objectContaining({ inviteToken: 'invite-token-0123456789' })]);
    });
    // The step after the answer belongs to this test, not to the next one.
    await waitFor(() => {
      expect(push).toHaveBeenCalled();
    });
    clearPendingInvite();
  });

  it('labels the button for sign-up on the register page', async () => {
    renderWithApi(<AppleSignIn mode="signup" />, { locale: 'en' });
    expect(await screen.findByRole('button', { name: /Sign up with Apple/ })).toBeInTheDocument();
    const terms = screen.getByRole('link', { name: 'terms of use' });
    expect(terms).toHaveAttribute('href', 'https://www.apple.com/legal/internet-services/icloud/');
    expect(terms).toHaveAttribute('target', '_blank');
    expect(terms).toHaveAttribute('rel', 'noopener noreferrer');
    expect(terms).toHaveAttribute('data-variant', 'external');
    expect(terms.parentElement).toHaveTextContent(
      'By continuing with Apple, you accept its terms of use',
    );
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
      <ScopeStub>
        <button type="button">Password sign-in</button>
        <AppleSignIn mode="signin" />
      </ScopeStub>,
      { locale: 'en' },
    );

    await clickApple();

    expect(await screen.findByLabelText(/Authentication code/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Password sign-in' })).not.toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });

  it('keeps its place with Retry when nonce has no web client', async () => {
    server.use(
      http.post('*/api/auth/apple/nonce', () =>
        HttpResponse.json({ nonce: nonceFor(1), webClientId: null, webRedirectUri: null }),
      ),
    );
    renderWithApi(<AppleSignIn mode="signin" />, { locale: 'en' });
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it.each([429, 500, 503])('keeps its block on nonce %i with Retry', async (status) => {
    server.use(
      http.post(
        '*/api/auth/apple/nonce',
        () =>
          HttpResponse.json(
            { statusCode: status, code: 'auth.external_unavailable', message: 'x', error: 'x' },
            { status },
          ),
        { once: true },
      ),
    );
    renderWithApi(<AppleSignIn next="/ok" mode="signin" />, { locale: 'en' });
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Retry' }));
    await clickApple();
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/ok');
    });
  });

  it('keeps its block with Retry when the return URL is on another origin', async () => {
    server.use(
      http.post('*/api/auth/apple/nonce', () =>
        HttpResponse.json({
          nonce: nonceFor(1),
          webClientId: SERVICES_ID,
          webRedirectUri: 'https://elsewhere.example/login',
        }),
      ),
    );
    renderWithApi(<AppleSignIn mode="signin" />, { locale: 'en' });
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('keeps the button disabled while a retried nonce is in flight, then uses the new one', async () => {
    const deferred = Promise.withResolvers<Response>();
    let nonceCalls = 0;
    let apiCalls = 0;
    server.use(
      http.post('*/api/auth/apple/nonce', async () => {
        nonceCalls += 1;
        if (nonceCalls === 2) return new HttpResponse('x', { status: 503 });
        if (nonceCalls === 3) return await deferred.promise;
        return HttpResponse.json({
          nonce: nonceFor(nonceCalls),
          webClientId: SERVICES_ID,
          webRedirectUri: REDIRECT,
        });
      }),
      http.post('*/api/auth/apple', () => {
        apiCalls += 1;
        return apiCalls === 1
          ? HttpResponse.json(
              { statusCode: 503, code: 'auth.external_unavailable', message: 'x', error: 'x' },
              { status: 503 },
            )
          : HttpResponse.json({ accessToken: 'access' });
      }),
    );
    renderWithApi(<AppleSignIn next="/ok" mode="signin" />, { locale: 'en' });

    await clickApple(); // First popup succeeds, spending nonce 1; the api then refuses with 503.
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(nonceCalls).toBe(3);
    });

    const button = screen.getByRole('button', { name: /Sign in with Apple/ });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(apple.signIn).toHaveBeenCalledTimes(1);

    deferred.resolve(
      HttpResponse.json({
        nonce: nonceFor(3),
        webClientId: SERVICES_ID,
        webRedirectUri: REDIRECT,
      }),
    );
    await waitFor(() => {
      expect(button).toBeEnabled();
    });
    await clickApple();

    expect(apple.init).toHaveBeenLastCalledWith(expect.objectContaining({ nonce: nonceFor(3) }));
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/ok');
    });
    expect(apiCalls).toBe(2);
  });

  it('sends a sign-in whose popup was opened before the nonce swap and finished after it', async () => {
    const popup = Promise.withResolvers<AppleSignInSuccess>();
    apple.signIn.mockReturnValueOnce(popup.promise);
    // Only what the swap reads is faked, and the clock still runs, so `waitFor` and MSW work.
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    renderWithApi(<AppleSignIn next="/ok" mode="signin" />, { locale: 'en' });
    await clickApple();
    expect(apple.signIn).toHaveBeenCalledTimes(1);
    expect(apple.init).toHaveBeenCalledWith(expect.objectContaining({ nonce: nonceFor(1) }));
    expect(nonces).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(SIGN_IN_NONCE_MAX_AGE_MS));
    await waitFor(() => {
      expect(nonces).toBe(2);
    });

    popup.resolve(SUCCESS);

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/ok');
    });
    expect(sent).toHaveLength(1);
  });

  it('says a 503 nonce could not load and keeps the keyboard focus on Retry', async () => {
    const user = userEvent.setup();
    server.use(
      http.post(
        '*/api/auth/apple/nonce',
        () =>
          HttpResponse.json(
            { statusCode: 503, code: 'auth.external_unavailable', message: 'x', error: 'x' },
            { status: 503 },
          ),
        { once: true },
      ),
    );
    renderWithApi(<AppleSignIn mode="signin" />, { locale: 'en' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load Sign in with Apple');

    screen.getByRole('button', { name: 'Retry' }).focus();
    await user.keyboard('{Enter}');

    const button = screen.getByRole('button', { name: /Sign in with Apple/ });
    expect(document.activeElement).toContainElement(button);
    expect(document.body).not.toHaveFocus();
    await waitFor(() => {
      expect(button).toBeEnabled();
    });
    await user.tab();
    expect(button).toHaveFocus();
  });

  it('re-inserts Apple JS on script Retry and signs in without reload', async () => {
    delete window.AppleID;
    renderWithApi(<AppleSignIn next="/ok" mode="signin" />, { locale: 'en' });
    const sel = 'script[src*="appleid"]';
    await waitFor(() => {
      expect(document.querySelectorAll(sel)).toHaveLength(1);
    });
    const firstScript = document.querySelector<HTMLScriptElement>(sel)!;
    act(() => {
      firstScript.dispatchEvent(new Event('error'));
    });

    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load Sign in with Apple');
    const user = userEvent.setup();
    // window.AppleID is still absent: Retry must insert a fresh <script> into the DOM.
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(document.querySelectorAll(sel)).toHaveLength(2);
    });
    const secondScript = document.querySelectorAll<HTMLScriptElement>(sel)[1]!;
    expect(secondScript).not.toBe(firstScript);
    expect(window.AppleID).toBeUndefined();

    window.AppleID = { auth: apple };
    await act(async () => {
      secondScript.dispatchEvent(new Event('load'));
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Sign in with Apple/ })).toBeEnabled(),
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Sign in with Apple/ }));

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/ok');
    });
    expect(apple.init).toHaveBeenCalledWith(expect.objectContaining({ nonce: nonceFor(1) }));
    expect(nonces).toBe(1);
  });

  it('opens the popup synchronously inside the click', async () => {
    renderWithApi(<AppleSignIn mode="signin" />, { locale: 'en' });
    const button = await screen.findByRole('button', { name: /Sign in with Apple/ });
    await waitFor(() => {
      expect(button).toBeEnabled();
    });

    fireEvent.click(button);

    // No await in between: anything async before signIn() would let the browser block the popup.
    expect(apple.init).toHaveBeenCalledTimes(1);
    expect(apple.signIn).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(push).toHaveBeenCalled();
    });
  });

  it('alerts on a popup error that is not a cancel', async () => {
    apple.signIn.mockRejectedValueOnce({ error: 'popup_blocked_by_browser' });
    renderWithApi(<AppleSignIn mode="signin" />, { locale: 'en' });

    await clickApple();

    expect(await screen.findByRole('alert')).toHaveTextContent('The Apple window didn’t open');
  });

  it('treats a declined authorization as a cancel', async () => {
    apple.signIn.mockRejectedValueOnce({ error: 'user_cancelled_authorize' });
    renderWithApi(<AppleSignIn mode="signin" />, { locale: 'en' });

    await clickApple();

    await waitFor(() => {
      expect(apple.signIn).toHaveBeenCalled();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('sends the name Apple shared once again on the retry after a failed call', async () => {
    let calls = 0;
    server.use(
      http.post('*/api/auth/apple', async ({ request }) => {
        calls += 1;
        sent.push(await request.json());
        return calls === 1
          ? HttpResponse.json(
              { statusCode: 503, code: 'auth.external_unavailable', message: 'x', error: 'x' },
              { status: 503 },
            )
          : HttpResponse.json({ accessToken: 'access' });
      }),
    );
    apple.signIn
      .mockResolvedValueOnce(SUCCESS)
      .mockResolvedValueOnce({ authorization: SUCCESS.authorization });
    renderWithApi(<AppleSignIn next="/invite/abc" mode="signin" />, { locale: 'en' });

    await clickApple();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await clickApple();

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/invite/abc');
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ name: { givenName: 'Grace' } });
  });

  it('fetches a fresh nonce instead of opening the popup with an expired one', async () => {
    const now = vi.spyOn(Date, 'now');
    renderWithApi(<AppleSignIn mode="signin" />, { locale: 'en' });
    const button = await screen.findByRole('button', { name: /Sign in with Apple/ });
    await waitFor(() => {
      expect(button).toBeEnabled();
    });
    // The tab slept: the timer has not fired, but the nonce is past its age.
    now.mockReturnValue(Date.now() + 9 * 60 * 1000);

    fireEvent.click(button);

    expect(apple.signIn).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(nonces).toBe(2);
    });
    now.mockRestore();
  });
});
