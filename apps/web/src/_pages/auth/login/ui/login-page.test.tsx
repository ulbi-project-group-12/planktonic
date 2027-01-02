import { screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { providerFirstHtmlTests, renderWithApi } from '@/shared/lib/testing';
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

  it('names the terms of GitHub itself, as the register page does', () => {
    renderWithApi(<LoginPage />, { locale: 'en' });

    const terms = screen
      .getAllByRole('link', { name: 'terms of use' })
      .find((el) => el.getAttribute('href') === GITHUB_TERMS_URL);
    expect(terms).toBeDefined();
    expect(terms!).toHaveAttribute('href', GITHUB_TERMS_URL);
    expect(terms!).toHaveAttribute('target', '_blank');
    expect(terms!).toHaveAttribute('rel', 'noopener noreferrer');
    expect(terms!).toHaveAttribute('data-variant', 'external');
    expect(terms!.parentElement).toHaveTextContent(
      'By continuing with GitHub, you accept its terms of use',
    );
    expect(within(terms!.parentElement!).queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('renders no block for a provider the server does not offer', () => {
    renderWithApi(<LoginPage providers={{ google: false, apple: false }} />, { locale: 'en' });

    expect(screen.queryByTestId('google-sign-in')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign in with Apple' })).not.toBeInTheDocument();
  });

  it('omits the return address when there is none', () => {
    renderWithApi(<LoginPage />, { locale: 'en' });

    expect(screen.getByRole('link', { name: 'Sign in with GitHub' })).toHaveAttribute(
      'href',
      '/api/auth/github',
    );
  });
});

it('only informs about our own texts and asks for nothing (UL-956)', () => {
  renderWithApi(<LoginPage />, { locale: 'en' });

  const line = screen.getByText(/can create an account in/);
  expect(line).not.toHaveTextContent(/accept|agree/);
  expect(within(line).getByRole('button', { name: 'terms of use' })).toBeVisible();
  expect(within(line).getByRole('link', { name: 'privacy policy' })).toHaveAttribute(
    'href',
    '/privacy',
  );
});

describe('provider availability before first HTML (UL-749)', () => {
  providerFirstHtmlTests(server, (p) => <LoginPage providers={p} />);
});
