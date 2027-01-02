import { type ReactNode, useState } from 'react';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRIVACY_POLICY_VERSION, TERMS_VERSION } from '@app/contracts';
import { sessionStore, setAccessTokenProvider } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { clearPendingInvite, savePendingInvite } from '@/shared/config';
import { renderWithApi } from '@/shared/lib/testing';
import type { GoogleAccountsId, GsiCredentialResponse } from '../model/google-identity';
import { GOOGLE_NONCE_MAX_AGE_MS, resetGoogleNonceCache } from '../model/google-nonce';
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
  vi.useRealTimers();
  delete window.google;
  document.querySelectorAll('script[src*="gsi"]').forEach((script) => {
    script.remove();
  });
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

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

/** Shows the button with the first nonce on a test clock; `advance` then reaches the swap. */
async function renderWithFirstNonce() {
  // Only what the swap reads is faked, and the clock still runs, so `waitFor` and MSW work.
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  renderWithApi(<GoogleSignIn next="/ok" mode="signin" />, { locale: 'en' });
  await screen.findByRole('button', { name: 'Google' });
  expect(nonces).toBe(1);
  if (!callback) throw new Error('GIS was not initialized');
  return callback;
}

/** Collects the tokens the api gets; the first `refusals` of them are refused. */
function recordSignIns(refusals = 0) {
  const sent: string[] = [];
  server.use(
    http.post('*/api/auth/google', async ({ request }) => {
      sent.push(((await request.json()) as { idToken: string }).idToken);
      return sent.length <= refusals
        ? HttpResponse.json(
            { statusCode: 401, code: 'auth.external_token_invalid', message: 'x', error: 'x' },
            { status: 401 },
          )
        : HttpResponse.json({ accessToken: 'a' });
    }),
  );
  return sent;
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
    expect(terms).toHaveAttribute('data-variant', 'external');
    expect(terms.parentElement).toHaveTextContent(
      'By continuing with Google, you accept its terms of use',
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

  it('sends the consent the page asked for together with the token (UL-956)', async () => {
    const consent = { privacyPolicyVersion: PRIVACY_POLICY_VERSION, termsVersion: TERMS_VERSION };
    let sent: unknown;
    server.use(
      http.post('*/api/auth/google', async ({ request }) => {
        sent = await request.json();
        return HttpResponse.json({ accessToken: 'access' });
      }),
    );
    renderWithApi(<GoogleSignIn mode="signup" consent={consent} />, { locale: 'en' });

    await signInWith('id.token.jwt');

    await waitFor(() => {
      expect(sent).toEqual({ idToken: 'id.token.jwt', consent });
    });
    // The step after the answer belongs to this test, not to the next one.
    await waitFor(() => {
      expect(push).toHaveBeenCalled();
    });
  });

  it('sends the invitation this browser keeps, on the sign-in page too (UL-962)', async () => {
    let sent: unknown;
    server.use(
      http.post('*/api/auth/google', async ({ request }) => {
        sent = await request.json();
        return HttpResponse.json({ accessToken: 'access' });
      }),
    );
    savePendingInvite('invite-token-0123456789');
    renderWithApi(<GoogleSignIn mode="signin" />, { locale: 'en' });

    await signInWith('id.token.jwt');

    await waitFor(() => {
      expect(sent).toEqual({ idToken: 'id.token.jwt', inviteToken: 'invite-token-0123456789' });
    });
    // The step after the answer belongs to this test, not to the next one.
    await waitFor(() => {
      expect(push).toHaveBeenCalled();
    });
    clearPendingInvite();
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

  it.each([429, 500, 503])('keeps the block on nonce %i with Retry', async (status) => {
    const user = userEvent.setup();
    server.use(
      http.post('*/api/auth/google/nonce', () => new HttpResponse('', { status }), { once: true }),
      http.post('*/api/auth/google', () => HttpResponse.json({ accessToken: 'a' })),
    );
    const { container } = renderWithApi(<GoogleSignIn next="/invite/abc" mode="signin" />, {
      locale: 'en',
    });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(container.querySelector('[aria-busy]')).toHaveAttribute('aria-busy', 'false');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(gis.renderButton).toHaveBeenCalledTimes(1);
    });

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('google-sign-in')).toBeVisible();
    // The failed request issued no nonce; the first successfully issued nonce is #1.
    expect(gis.initialize).toHaveBeenLastCalledWith(
      expect.objectContaining({ nonce: nonceFor(1) }),
    );

    await signInWith('id.token.jwt');
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/invite/abc');
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps its block with Retry when nonce has no web client', async () => {
    server.use(
      http.post('*/api/auth/google/nonce', () => HttpResponse.json({ nonce: nonceFor(1) })),
    );
    renderWithApi(<GoogleSignIn mode="signin" />, { locale: 'en' });
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('retires the spent button and its callback while a retried nonce is in flight', async () => {
    const deferred = Promise.withResolvers<Response>();
    let nonceCalls = 0;
    const sent: string[] = [];
    server.use(
      http.post('*/api/auth/google/nonce', async () => {
        nonceCalls += 1;
        if (nonceCalls === 2) return new HttpResponse('x', { status: 503 });
        if (nonceCalls === 3) return await deferred.promise;
        return HttpResponse.json({ nonce: nonceFor(nonceCalls), webClientId: CLIENT_ID });
      }),
      http.post('*/api/auth/google', async ({ request }) => {
        const body = (await request.json()) as { idToken: string };
        sent.push(body.idToken);
        return sent.length === 1
          ? HttpResponse.json(
              { statusCode: 503, code: 'auth.external_unavailable', message: 'x', error: 'x' },
              { status: 503 },
            )
          : HttpResponse.json({ accessToken: 'a' });
      }),
    );
    renderWithApi(<GoogleSignIn next="/ok" mode="signin" />, { locale: 'en' });
    await waitFor(() => {
      expect(gis.renderButton).toHaveBeenCalledTimes(1);
    });
    const firstCallback = callback;

    // Callback 1 spends nonce A; the api refuses; automatic nonce refresh (call 2) fails with 503.
    await signInWith('id.token.first');
    expect(firstCallback).toBeDefined();
    await screen.findByRole('button', { name: 'Retry' });
    expect(screen.queryByRole('button', { name: 'Google' })).not.toBeInTheDocument();

    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(nonceCalls).toBe(3);
    });

    // Nonce 3 is still in flight: slot keeps its height, but the old button DOM is not back.
    expect(screen.getByTestId('google-sign-in')).toBeVisible();
    expect(screen.getByTestId('google-sign-in')).toBeEmptyDOMElement();
    expect(screen.queryByRole('button', { name: 'Google' })).not.toBeInTheDocument();
    act(() => {
      firstCallback?.({ credential: 'stale.token' });
    });
    expect(sent).toEqual(['id.token.first']);

    deferred.resolve(HttpResponse.json({ nonce: nonceFor(3), webClientId: CLIENT_ID }));
    await screen.findByRole('button', { name: 'Google' });
    await waitFor(() => {
      expect(gis.initialize).toHaveBeenLastCalledWith(
        expect.objectContaining({ nonce: nonceFor(3) }),
      );
    });
    expect(screen.getByTestId('google-sign-in')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();

    // Even after recovery, the retired callback stays inert; the new callback signs in.
    act(() => {
      firstCallback?.({ credential: 'stale-again.token' });
    });
    await signInWith('id.token.fresh');

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/ok');
    });
    expect(sent).toEqual(['id.token.first', 'id.token.fresh']);
  });

  it('sends a sign-in whose popup was opened before the nonce swap and finished after it', async () => {
    const sent = recordSignIns();
    const oldCallback = await renderWithFirstNonce();
    await advance(GOOGLE_NONCE_MAX_AGE_MS);
    await waitFor(() => {
      expect(gis.renderButton).toHaveBeenCalledTimes(2);
    });
    await advance(1_000);

    act(() => {
      oldCallback({ credential: 'late.token' });
    });

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/ok');
    });
    expect(sent).toEqual(['late.token']);
  });

  it('keeps the old button and its callback while the swap is in flight', async () => {
    const swap = Promise.withResolvers<Response>();
    const sent = recordSignIns(1);
    const oldCallback = await renderWithFirstNonce();
    const asked = vi.fn(() => swap.promise);
    server.use(http.post('*/api/auth/google/nonce', asked));
    await advance(GOOGLE_NONCE_MAX_AGE_MS);
    await waitFor(() => {
      expect(asked).toHaveBeenCalledTimes(1);
    });

    expect(screen.getByRole('button', { name: 'Google' })).toBeVisible();
    act(() => {
      oldCallback({ credential: 'mid-swap.token' });
    });
    // Refused: the nonce is spent, so the old button goes and its callback stays silent.
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t sign in with Google');
    expect(screen.queryByRole('button', { name: 'Google' })).not.toBeInTheDocument();
    act(() => {
      oldCallback({ credential: 'spent.token' });
    });

    swap.resolve(HttpResponse.json({ nonce: nonceFor(2), webClientId: CLIENT_ID }));
    await screen.findByRole('button', { name: 'Google' });
    act(() => {
      oldCallback({ credential: 'spent-again.token' });
    });
    await signInWith('fresh.token');
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/ok');
    });
    expect(sent).toEqual(['mid-swap.token', 'fresh.token']);
    // The effect re-ran after the refusal, but shared the pending request.
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('lets a running sign-in finish when the swap fails', async () => {
    const sent = recordSignIns();
    const oldCallback = await renderWithFirstNonce();
    server.use(http.post('*/api/auth/google/nonce', () => new HttpResponse('', { status: 503 })));
    await advance(GOOGLE_NONCE_MAX_AGE_MS);
    await screen.findByRole('button', { name: 'Retry' });

    act(() => {
      oldCallback({ credential: 'late.token' });
    });

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/ok');
    });
    expect(sent).toEqual(['late.token']);
  });

  it('says a 503 nonce could not load and keeps the keyboard focus on Retry', async () => {
    const user = userEvent.setup();
    server.use(
      http.post(
        '*/api/auth/google/nonce',
        () =>
          HttpResponse.json(
            { statusCode: 503, code: 'auth.external_unavailable', message: 'x', error: 'x' },
            { status: 503 },
          ),
        { once: true },
      ),
    );
    renderWithApi(<GoogleSignIn mode="signin" />, { locale: 'en' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load Google sign-in');

    screen.getByRole('button', { name: 'Retry' }).focus();
    await user.keyboard('{Enter}');

    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(document.activeElement).toContainElement(screen.getByTestId('google-sign-in'));
    expect(document.body).not.toHaveFocus();
    // The next Tab goes on from the block, not from the top of the page.
    await screen.findByRole('button', { name: 'Google' });
    await user.tab();
    expect(screen.getByRole('button', { name: 'Google' })).toHaveFocus();
  });

  it('re-inserts GIS on script Retry and signs in without reload', async () => {
    const sent: string[] = [];
    delete window.google;
    renderWithApi(<GoogleSignIn next="/ok" mode="signin" />, { locale: 'en' });
    server.use(
      http.post('*/api/auth/google', async ({ request }) => {
        sent.push(((await request.json()) as { idToken: string }).idToken);
        return HttpResponse.json({ accessToken: 'a' });
      }),
    );
    const sel = 'script[src*="gsi"]';
    await waitFor(() => {
      expect(document.querySelectorAll(sel)).toHaveLength(1);
    });
    const firstScript = document.querySelector<HTMLScriptElement>(sel)!;
    act(() => {
      firstScript.dispatchEvent(new Event('error'));
    });

    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load Google sign-in');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(document.querySelectorAll(sel)).toHaveLength(2);
    });
    const secondScript = document.querySelectorAll<HTMLScriptElement>(sel)[1]!;
    expect(secondScript).not.toBe(firstScript);
    expect(window.google).toBeUndefined();

    window.google = { accounts: { id: gis } };
    await act(async () => {
      secondScript.dispatchEvent(new Event('load'));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(gis.renderButton).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId('google-sign-in')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await signInWith('fresh.google.token');
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/ok');
    });
    expect(sent).toEqual(['fresh.google.token']);
    expect(nonces).toBe(1);
  });
});
