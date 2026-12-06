import { screen } from '@testing-library/react';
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
  it('is a plain link to the api start with the return address', () => {
    renderWithApi(<RegisterPage next="/invite/abc" />, { locale: 'en' });

    expect(screen.getByRole('link', { name: 'Sign up with GitHub' })).toHaveAttribute(
      'href',
      '/api/auth/github?next=%2Finvite%2Fabc',
    );
    expect(
      screen.getByText('By continuing with GitHub, you accept the terms of use'),
    ).toBeInTheDocument();
  });
});
