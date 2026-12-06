import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { renderWithApi } from '@/shared/lib/testing';
import { LoginPage } from './login-page';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

describe('the GitHub sign-in button', () => {
  it('is a plain link to the api start with the return address', () => {
    renderWithApi(<LoginPage next="/invite/abc" />, { locale: 'en' });

    const link = screen.getByRole('link', { name: 'Sign in with GitHub' });
    // A full navigation, not the router: the api answers with the redirect chain to GitHub.
    expect(link.tagName).toBe('A');
    expect(link).toHaveAttribute('href', '/api/auth/github?next=%2Finvite%2Fabc');
  });

  it('names the terms a new account accepts, as the register page does', () => {
    renderWithApi(<LoginPage />, { locale: 'en' });

    // GitHub on /login creates the account when nothing matches: the same consent line applies.
    expect(
      screen.getByText('By continuing with GitHub, you accept the terms of use'),
    ).toBeInTheDocument();
  });

  it('omits the return address when there is none', () => {
    renderWithApi(<LoginPage />, { locale: 'en' });

    expect(screen.getByRole('link', { name: 'Sign in with GitHub' })).toHaveAttribute(
      'href',
      '/api/auth/github',
    );
  });
});
