import { screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { renderWithApi } from '@/shared/lib/testing';
import { LoginPage } from './login-page';

const button = vi.hoisted(() => vi.fn<(props: { consent?: unknown }) => null>(() => null));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/features/google-sign-in', () => ({ GoogleSignIn: button }));
vi.mock('@/features/apple-sign-in', () => ({ AppleSignIn: button }));

beforeEach(() => {
  button.mockClear();
});

it('gives Google and Apple no consent: nobody is asked here (UL-956)', () => {
  renderWithApi(<LoginPage providers={{ google: true, apple: true }} />);

  const consent = undefined;
  expect(button.mock.calls.map(([props]) => props.consent)).toEqual([consent, consent]);
});

it.each([undefined, 'open', 'invite_only'] as const)(
  'leads to the registration when it is %s (UL-962)',
  (registration) => {
    renderWithApi(<LoginPage next="/invite" registration={registration} />);
    expect(screen.getByRole('link', { name: 'Sign up' })).toHaveAttribute(
      'href',
      '/register?next=%2Finvite',
    );
  },
);

it('does not offer a closed registration, and keeps every way to sign in (UL-962)', () => {
  renderWithApi(<LoginPage providers={{ google: true, apple: true }} registration="closed" />);
  expect(screen.queryByRole('link', { name: 'Sign up' })).not.toBeInTheDocument();
  expect(screen.getByText('New accounts can’t be created right now.')).toBeInTheDocument();
  expect(button.mock.calls).toHaveLength(2);
  expect(screen.getByRole('link', { name: 'Sign in with GitHub' })).toBeInTheDocument();
});
