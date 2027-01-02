import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PRIVACY_POLICY_VERSION, TERMS_VERSION } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { providerFirstHtmlTests, renderWithApi } from '@/shared/lib/testing';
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

  it('renders no block for a provider the server does not offer', () => {
    renderWithApi(<RegisterPage providers={{ google: false, apple: false }} />, { locale: 'en' });

    expect(screen.queryByTestId('google-sign-in')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign up with Apple' })).not.toBeInTheDocument();
  });

  it('is a plain link to the api start with the return address and the texts accepted', () => {
    renderWithApi(<RegisterPage next="/invite/abc" />, { locale: 'en' });

    expect(screen.getByRole('link', { name: 'Sign up with GitHub' })).toHaveAttribute(
      'href',
      `/api/auth/github?next=%2Finvite%2Fabc&privacyPolicyVersion=${PRIVACY_POLICY_VERSION}&termsVersion=${TERMS_VERSION}`,
    );
    const terms = githubTermsLink();
    expect(terms).toHaveAttribute('href', GITHUB_TERMS_URL);
    expect(terms).toHaveAttribute('target', '_blank');
    expect(terms).toHaveAttribute('rel', 'noopener noreferrer');
    expect(terms).toHaveAttribute('data-variant', 'external');
    expect(terms.parentElement).toHaveTextContent(
      'By continuing with GitHub, you accept its terms of use',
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
    expect(line).toHaveTextContent('By continuing with GitHub, you accept its terms of use');
    expect(within(line!).queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('our own texts next to the external buttons (UL-956)', () => {
  it('asks to accept both before the first button', () => {
    renderWithApi(<RegisterPage />, { locale: 'en' });

    const line = screen.getByText(/By pressing one, you accept/);
    expect(line).toHaveTextContent(/accept its terms of use and agree to the processing of your/);
    expect(within(line).getByRole('link', { name: 'privacy policy' })).toHaveAttribute(
      'href',
      '/privacy',
    );
    const github = screen.getByRole('link', { name: 'Sign up with GitHub' });
    expect(line.compareDocumentPosition(github)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('opens the terms only for reading and gives the focus back', async () => {
    const user = userEvent.setup();
    renderWithApi(<RegisterPage />, { locale: 'en' });
    const line = screen.getByText(/By pressing one, you accept/);
    const terms = within(line).getByRole('button', { name: 'terms of use' });

    await user.click(terms);
    expect(screen.getByRole('dialog', { name: 'Terms of Use' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Accept/ })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');

    await waitFor(() => {
      expect(terms).toHaveFocus();
    });
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });
});

describe('provider availability before first HTML (UL-749)', () => {
  providerFirstHtmlTests(server, (p) => <RegisterPage providers={p} />);
});
