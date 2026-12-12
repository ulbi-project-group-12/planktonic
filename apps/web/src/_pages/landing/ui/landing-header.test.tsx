import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithIntl } from '@/shared/lib/testing';
import { SAME_HOST_LINKS } from '../model/links';
import { LandingHeader } from './landing-header';

let search = '';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(search),
}));

function returnToOf(name: string) {
  const switcher = screen.getByRole('group', { name: 'Language' });
  const href = within(switcher).getByRole('link', { name }).getAttribute('href') ?? '';
  return new URL(href, 'http://localhost').searchParams.get('returnTo');
}

describe('LandingHeader language switch', () => {
  beforeEach(() => {
    search = '';
  });

  it('returns to the landing', () => {
    renderWithIntl(<LandingHeader links={SAME_HOST_LINKS} />);

    expect(returnToOf('Русский')).toBe('/');
    expect(returnToOf('English')).toBe('/');
  });

  it('keeps the landing query, e.g. campaign tags', () => {
    search = 'utm_source=example&utm_medium=mail';
    renderWithIntl(<LandingHeader links={SAME_HOST_LINKS} />);

    expect(returnToOf('Русский')).toBe('/?utm_source=example&utm_medium=mail');
    expect(returnToOf('English')).toBe('/?utm_source=example&utm_medium=mail');
  });
});

describe('LandingHeader logo', () => {
  it('shows the brand mark in a home link named after the product', () => {
    renderWithIntl(<LandingHeader links={SAME_HOST_LINKS} />);

    const home = screen.getByRole('link', { name: PRODUCT_DISPLAY_NAME });
    expect(home).toHaveAttribute('href', '/');
    expect(home.querySelector('[data-slot="brand-mark"]')).toHaveAttribute('aria-hidden', 'true');
  });
});
