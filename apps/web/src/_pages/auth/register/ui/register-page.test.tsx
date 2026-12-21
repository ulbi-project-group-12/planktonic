import { screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { renderWithApi } from '@/shared/lib/testing';
import { RegisterPage } from './register-page';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

// Radix renders a hidden native checkbox inside a <form> and sizes it with ResizeObserver,
// which jsdom lacks.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

describe('the GitHub sign-up button', () => {
  const GITHUB_TERMS_URL =
    'https://docs.github.com/en/site-policy/github-terms/github-terms-of-service';

  function githubTermsLink() {
    const terms = screen
      .getAllByRole('link', { name: 'terms of use' })
      .find((el) => el.getAttribute('href') === GITHUB_TERMS_URL);
    expect(terms).toBeDefined();
    return terms!;
  }

  it('stays above the providers that can vanish, so that it does not move (UL-836)', () => {
    renderWithApi(<RegisterPage />, { locale: 'en' });

    const link = screen.getByRole('link', { name: 'Sign up with GitHub' });
    expect(link.compareDocumentPosition(screen.getByTestId('google-sign-in'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('is a plain link to the api start with the return address', () => {
    renderWithApi(<RegisterPage next="/invite/abc" />, { locale: 'en' });

    expect(screen.getByRole('link', { name: 'Sign up with GitHub' })).toHaveAttribute(
      'href',
      '/api/auth/github?next=%2Finvite%2Fabc',
    );
    const terms = githubTermsLink();
    expect(terms).toHaveAttribute('href', GITHUB_TERMS_URL);
    expect(terms).toHaveAttribute('target', '_blank');
    expect(terms).toHaveAttribute('rel', 'noopener noreferrer');
    expect(terms.parentElement).toHaveTextContent(
      'By continuing with GitHub, you accept the terms of use',
    );
  });
});

describe('the GitHub terms line', () => {
  const GITHUB_TERMS_URL =
    'https://docs.github.com/en/site-policy/github-terms/github-terms-of-service';

  it('keeps the full text around an external link', () => {
    renderWithApi(<RegisterPage />, { locale: 'en' });

    const terms = screen
      .getAllByRole('link', { name: 'terms of use' })
      .find((el) => el.getAttribute('href') === GITHUB_TERMS_URL);
    expect(terms).toBeDefined();
    const line = terms!.parentElement;
    expect(line).toHaveTextContent('By continuing with GitHub, you accept the terms of use');
    expect(within(line!).queryByRole('dialog')).not.toBeInTheDocument();
  });
});
