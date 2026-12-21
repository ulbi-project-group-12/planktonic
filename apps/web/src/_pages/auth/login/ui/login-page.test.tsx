import { screen, within } from '@testing-library/react';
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

  const GITHUB_TERMS_URL =
    'https://docs.github.com/en/site-policy/github-terms/github-terms-of-service';

  it('names the terms a new account accepts, as the register page does', () => {
    renderWithApi(<LoginPage />, { locale: 'en' });

    // GitHub on /login creates the account when nothing matches: the same consent line applies.
    const terms = screen
      .getAllByRole('link', { name: 'terms of use' })
      .find((el) => el.getAttribute('href') === GITHUB_TERMS_URL);
    expect(terms).toBeDefined();
    expect(terms!).toHaveAttribute('href', GITHUB_TERMS_URL);
    expect(terms!).toHaveAttribute('target', '_blank');
    expect(terms!).toHaveAttribute('rel', 'noopener noreferrer');
    expect(terms!.parentElement).toHaveTextContent(
      'By continuing with GitHub, you accept the terms of use',
    );
    expect(within(terms!.parentElement!).queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('omits the return address when there is none', () => {
    renderWithApi(<LoginPage />, { locale: 'en' });

    expect(screen.getByRole('link', { name: 'Sign in with GitHub' })).toHaveAttribute(
      'href',
      '/api/auth/github',
    );
  });
});

// A server without Google or Apple sign-in removes their blocks after the page is shown. A link
// below them would move under the pointer, and a press that started on it would be lost (UL-836).
it('keeps the other ways to sign in above the providers that can vanish', () => {
  renderWithApi(<LoginPage />);

  const google = screen.getByTestId('google-sign-in');
  for (const name of ['Sign in with an email link', 'Sign in with GitHub']) {
    const link = screen.getByRole('link', { name });
    expect(link.compareDocumentPosition(google)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  }
});
