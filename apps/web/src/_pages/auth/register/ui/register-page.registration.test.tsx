import { act, screen, waitFor } from '@testing-library/react';
import type { RegistrationMode } from '@app/contracts';
import { renderToString } from 'react-dom/server';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearPendingInvite, PENDING_INVITE_KEY, savePendingInvite } from '@/shared/config';
import { IntlTestProvider, renderWithApi } from '@/shared/lib/testing';
import { RegisterPage } from './register-page';

const button = vi.hoisted(() => vi.fn(() => <button type="button">provider</button>));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/features/google-sign-in', () => ({ GoogleSignIn: button }));
vi.mock('@/features/apple-sign-in', () => ({ AppleSignIn: button }));
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const TOKEN = 'invite-token-0123456789';
const both = { google: true, apple: true };
type Mode = RegistrationMode | undefined;

function expectForm() {
  expect(screen.getByRole('button', { name: 'Create account' })).toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: 'provider' })).toHaveLength(2);
  expect(screen.getByRole('link', { name: 'Sign up with GitHub' })).toBeInTheDocument();
  expect(screen.getByRole('checkbox')).not.toBeChecked();
}

function expectNoWayToRegister() {
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Sign up with GitHub' })).not.toBeInTheDocument();
  // No consent is asked where nothing can be created.
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  expect(screen.queryByText(/By pressing one, you accept/)).not.toBeInTheDocument();
}

describe('RegisterPage by registration mode (UL-962)', () => {
  beforeEach(() => {
    clearPendingInvite();
  });
  afterEach(() => {
    clearPendingInvite();
    // Every state leads a person with an account to the sign-in, the address to return to included.
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute(
      'href',
      '/login?next=%2Finvite',
    );
  });

  const render = (registration: Mode) =>
    renderWithApi(<RegisterPage next="/invite" providers={both} registration={registration} />);

  it.each<[Mode, string | undefined]>([
    ['open', undefined],
    ['open', TOKEN],
    ['invite_only', TOKEN],
    // The options could not be read: the api decides.
    [undefined, undefined],
    [undefined, TOKEN],
  ])('%s with the invitation %s: the form and every provider', (mode, token) => {
    if (token) savePendingInvite(token);
    render(mode);
    expectForm();
  });

  it.each([undefined, TOKEN])('closed with the invitation %s: a note', (token) => {
    if (token) savePendingInvite(token);
    render('closed');
    expect(screen.getByText('Registration is closed')).toBeInTheDocument();
    expectNoWayToRegister();
  });

  it('invite_only without an invitation: a note in a live region', () => {
    render('invite_only');
    expect(screen.getByRole('status')).toHaveTextContent('Registration is by invitation only');
    expectNoWayToRegister();
  });

  it('invite_only: an invitation kept for over a day counts as none', () => {
    savePendingInvite(TOKEN, Date.now() - 25 * 60 * 60 * 1_000);
    render('invite_only');
    expect(screen.getByRole('status')).toHaveTextContent(
      'open the link from your invitation again',
    );
    expectNoWayToRegister();
  });

  it('invite_only: shows the form once the link is opened in another tab, and keeps it', async () => {
    const user = userEvent.setup();
    render('invite_only');
    savePendingInvite(TOKEN);
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: PENDING_INVITE_KEY }));
    });
    expectForm();
    await user.type(screen.getByLabelText(/Email/), 'ada@example.com');

    clearPendingInvite();
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: PENDING_INVITE_KEY }));
    });
    await waitFor(() => {
      expect(screen.getByLabelText(/Email/)).toHaveValue('ada@example.com');
    });
  });
});

it('invite_only: the first HTML holds neither the form nor the note, so nothing flashes', () => {
  const html = renderToString(
    <IntlTestProvider>
      <RegisterPage registration="invite_only" />
    </IntlTestProvider>,
  );
  expect(html).toContain('Checking for an invitation');
  expect(html).not.toContain('<form');
  expect(html).not.toContain('by invitation only');
});
