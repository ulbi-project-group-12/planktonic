import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { PasskeysSection } from './passkeys-section';

const browser = vi.hoisted(() => ({
  startRegistration: vi.fn(),
  browserSupportsWebAuthn: vi.fn(() => true),
}));
vi.mock('@simplewebauthn/browser', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@simplewebauthn/browser')>()),
  startRegistration: browser.startRegistration,
  browserSupportsWebAuthn: browser.browserSupportsWebAuthn,
}));

const KEY = {
  id: '0190d7a4-0000-7000-8000-000000000001',
  name: 'Chrome on macOS',
  createdAt: '2026-12-01T10:00:00.000Z',
  lastUsedAt: null,
  backedUp: true,
};
const CREDENTIAL = {
  id: 'cred',
  rawId: 'cred',
  type: 'public-key',
  response: { clientDataJSON: 'e30', attestationObject: 'e30' },
  clientExtensionResults: {},
};
const OPTIONS = {
  rp: { id: 'planktonic.app', name: 'planktonic' },
  user: { id: 'dXNlcg', name: 'ada@example.com', displayName: 'Ada' },
  challenge: 'Y2hhbGxlbmdl',
  pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
};

function listed(
  passkeys: unknown[],
  reauthentication = { password: true, code: false, recentSignIn: false },
) {
  return http.get('*/api/auth/passkeys', () => HttpResponse.json({ passkeys, reauthentication }));
}

describe('PasskeysSection', () => {
  beforeEach(() => {
    browser.startRegistration.mockReset();
    browser.browserSupportsWebAuthn.mockReturnValue(true);
  });

  it('lists the passkeys and removes one after the password and the code', async () => {
    let removed: unknown;
    server.use(
      listed([KEY], { password: true, code: true, recentSignIn: false }),
      http.post('*/api/auth/passkeys/:id/delete', async ({ request, params }) => {
        removed = { id: params.id, body: await request.json() };
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<PasskeysSection />, { locale: 'en' });

    expect(await screen.findByText('Chrome on macOS')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Remove the passkey Chrome on macOS' }));
    const submit = screen.getByRole('button', { name: 'Remove' });
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText('Password'), 'correct-password');
    await user.type(screen.getByLabelText('Authentication code'), '123456');
    await user.click(submit);

    await waitFor(() => {
      expect(removed).toEqual({
        id: KEY.id,
        body: { password: 'correct-password', code: '123456' },
      });
    });
    expect(await screen.findByText('Passkey “Chrome on macOS” removed')).toBeInTheDocument();
  });

  it('adds a passkey: re-authentication, the browser prompt, then the api', async () => {
    let optionsBody: unknown;
    let registered: unknown;
    server.use(
      listed([]),
      http.post('*/api/auth/passkeys/registration-options', async ({ request }) => {
        optionsBody = await request.json();
        return HttpResponse.json({ options: OPTIONS });
      }),
      http.post('*/api/auth/passkeys', async ({ request }) => {
        registered = await request.json();
        return HttpResponse.json(KEY, { status: 201 });
      }),
    );
    browser.startRegistration.mockResolvedValue(CREDENTIAL);
    const user = userEvent.setup();
    renderWithApi(<PasskeysSection />, { locale: 'en' });

    expect(await screen.findByText('No passkeys yet.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add a passkey' }));
    await user.type(screen.getByLabelText('Password'), 'correct-password');
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    await waitFor(() => {
      expect(registered).toEqual({ credential: CREDENTIAL });
    });
    expect(optionsBody).toEqual({ password: 'correct-password' });
    expect(browser.startRegistration).toHaveBeenCalledWith({ optionsJSON: OPTIONS });
    expect(await screen.findByText('Passkey “Chrome on macOS” added')).toBeInTheDocument();
  });

  it('asks an account without factors for nothing and explains the recent sign-in rule', async () => {
    let optionsBody: unknown;
    server.use(
      listed([], { password: false, code: false, recentSignIn: true }),
      http.post('*/api/auth/passkeys/registration-options', async ({ request }) => {
        optionsBody = await request.json();
        return HttpResponse.json({ code: 'auth.recent_sign_in_required' }, { status: 403 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<PasskeysSection />, { locale: 'en' });

    await user.click(await screen.findByRole('button', { name: 'Add a passkey' }));
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    expect(screen.getByText(/within 10 minutes of signing in/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    await waitFor(() => {
      expect(optionsBody).toEqual({});
    });
    expect(await screen.findByText('The action failed')).toBeInTheDocument();
    expect(browser.startRegistration).not.toHaveBeenCalled();
  });

  it('treats a closed prompt as a soft cancel and retries without a new code', async () => {
    let optionsCalls = 0;
    let registered: unknown;
    server.use(
      listed([], { password: true, code: true, recentSignIn: false }),
      http.post('*/api/auth/passkeys/registration-options', () => {
        optionsCalls += 1;
        return HttpResponse.json({ options: OPTIONS });
      }),
      http.post('*/api/auth/passkeys', async ({ request }) => {
        registered = await request.json();
        return HttpResponse.json(KEY, { status: 201 });
      }),
    );
    browser.startRegistration
      .mockRejectedValueOnce(Object.assign(new Error('closed'), { name: 'NotAllowedError' }))
      .mockResolvedValueOnce(CREDENTIAL);
    const user = userEvent.setup();
    renderWithApi(<PasskeysSection />, { locale: 'en' });

    await user.click(await screen.findByRole('button', { name: 'Add a passkey' }));
    await user.type(screen.getByLabelText('Password'), 'correct-password');
    await user.type(screen.getByLabelText('Authentication code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByText(/The passkey prompt was closed/)).toBeInTheDocument();
    // Not a red alert, and the spent code is not asked for again.
    expect(screen.queryByText('The action failed')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Authentication code')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Continue' }));

    await waitFor(() => {
      expect(registered).toEqual({ credential: CREDENTIAL });
    });
    expect(optionsCalls).toBe(1);
    expect(browser.startRegistration).toHaveBeenCalledTimes(2);
  });

  it('offers no add button in a browser without WebAuthn', async () => {
    browser.browserSupportsWebAuthn.mockReturnValue(false);
    server.use(listed([KEY]));
    renderWithApi(<PasskeysSection />, { locale: 'en' });

    expect(await screen.findByText('This browser can’t create passkeys.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add a passkey' })).not.toBeInTheDocument();
    // Removing still works: a key may have been made elsewhere.
    expect(
      screen.getByRole('button', { name: 'Remove the passkey Chrome on macOS' }),
    ).toBeInTheDocument();
  });
});
