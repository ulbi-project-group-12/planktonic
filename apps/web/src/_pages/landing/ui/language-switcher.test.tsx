import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { landingDictionaries } from '../config/dictionaries';
import { LanguageSwitcher } from './language-switcher';

describe('LanguageSwitcher', () => {
  it('is a labelled group of links that work without JS', () => {
    render(<LanguageSwitcher locale="ru" labels={landingDictionaries.ru.languageSwitcher} />);

    const group = screen.getByRole('group', { name: 'Язык' });
    expect(group).toBeInTheDocument();
    const english = screen.getByRole('link', { name: 'English' });
    const russian = screen.getByRole('link', { name: 'Русский' });
    expect(english).toHaveAttribute('href', '/?lang=en');
    expect(russian).toHaveAttribute('href', '/?lang=ru');
    expect(english).toHaveAttribute('lang', 'en');
    expect(english).toHaveAttribute('hreflang', 'en');
  });

  it('announces the current language', () => {
    render(<LanguageSwitcher locale="en" labels={landingDictionaries.en.languageSwitcher} />);

    expect(screen.getByRole('group', { name: 'Language' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'English' })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('link', { name: 'Русский' })).not.toHaveAttribute('aria-current');
  });

  it('shows the short codes and is reachable from the keyboard', async () => {
    const user = userEvent.setup();
    render(<LanguageSwitcher locale="ru" labels={landingDictionaries.ru.languageSwitcher} />);

    expect(screen.getByText('EN')).toBeVisible();
    expect(screen.getByText('RU')).toBeVisible();
    await user.tab();
    expect(screen.getByRole('link', { name: 'Русский' })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('link', { name: 'English' })).toHaveFocus();
  });
});
