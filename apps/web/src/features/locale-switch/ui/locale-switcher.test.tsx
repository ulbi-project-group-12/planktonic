import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { renderWithIntl } from '@/shared/lib/testing';
import { LocaleSwitcher } from './locale-switcher';

vi.mock('next/navigation', () => ({
  usePathname: () => '/workspaces/acme',
}));

describe('LocaleSwitcher', () => {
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
