import { screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IntlTestProvider, renderWithIntl } from '@/shared/lib/testing';
import { LocaleSwitcher } from './locale-switcher';

let search = '';

vi.mock('next/navigation', () => ({
  usePathname: () => '/workspaces/acme',
  useSearchParams: () => new URLSearchParams(search),
}));

describe('LocaleSwitcher', () => {
  beforeEach(() => {
    search = '';
  });

  it('is a labelled group of plain links back to the current page', () => {
    renderWithIntl(<LocaleSwitcher />);

    expect(screen.getByRole('group', { name: 'Language' })).toBeInTheDocument();
    const russian = screen.getByRole('link', { name: 'Русский' });
    expect(russian).toHaveAttribute('href', '/set-locale?locale=ru&returnTo=%2Fworkspaces%2Facme');
    expect(russian).toHaveAttribute('lang', 'ru');
    expect(russian).toHaveAttribute('hreflang', 'ru');
    expect(screen.getByRole('link', { name: 'English' })).toHaveAttribute(
      'href',
      '/set-locale?locale=en&returnTo=%2Fworkspaces%2Facme',
    );
  });

  it('keeps the query of the current page, e.g. the sign-in return address', () => {
    search = 'next=%2Fworkspaces%2Facme%3Ftab%3Dmembers&invite=abc';
    renderWithIntl(<LocaleSwitcher />);

    const href = screen.getByRole('link', { name: 'Русский' }).getAttribute('href') ?? '';
    const params = new URL(href, 'http://localhost').searchParams;
    expect(params.get('locale')).toBe('ru');
    expect(params.get('returnTo')).toBe(
      '/workspaces/acme?next=%2Fworkspaces%2Facme%3Ftab%3Dmembers&invite=abc',
    );
  });

  it('keeps the query already in the server HTML, before hydration and without JS', () => {
    search = 'next=%2Fworkspaces%2Facme&token=abc';
    const html = renderToString(
      <IntlTestProvider>
        <LocaleSwitcher />
      </IntlTestProvider>,
    );

    // No Suspense fallback with a path-only link: both links carry the full address.
    expect(html).not.toContain('<!--$');
    const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map(([, href]) =>
      new URL((href ?? '').replaceAll('&amp;', '&'), 'http://localhost').searchParams.get(
        'returnTo',
      ),
    );
    expect(hrefs).toEqual([
      '/workspaces/acme?next=%2Fworkspaces%2Facme&token=abc',
      '/workspaces/acme?next=%2Fworkspaces%2Facme&token=abc',
    ]);
  });

  it('announces the current language', () => {
    renderWithIntl(<LocaleSwitcher />, { locale: 'ru' });

    expect(screen.getByRole('group', { name: 'Язык' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Русский' })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('link', { name: 'English' })).not.toHaveAttribute('aria-current');
  });

  it('takes an explicit page to come back to', () => {
    renderWithIntl(<LocaleSwitcher returnTo="/" />);

    expect(screen.getByRole('link', { name: 'Русский' })).toHaveAttribute(
      'href',
      '/set-locale?locale=ru&returnTo=%2F',
    );
  });

  it('shows the short codes and is reachable from the keyboard', async () => {
    const user = userEvent.setup();
    renderWithIntl(<LocaleSwitcher />);

    expect(screen.getByText('EN')).toBeVisible();
    expect(screen.getByText('RU')).toBeVisible();
    await user.tab();
    expect(screen.getByRole('link', { name: 'English' })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('link', { name: 'Русский' })).toHaveFocus();
  });
});
