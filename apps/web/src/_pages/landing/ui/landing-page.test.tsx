import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LandingPage } from './landing-page';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

describe('LandingPage in Russian', () => {
  it('renders the hero with the promise and the main call to action', () => {
    render(<LandingPage locale="ru" />);

    expect(
      screen.getByRole('heading', { level: 1, name: /Обсуждения, задачи и код/ }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Зарегистрироваться/ }).length).toBeGreaterThan(0);
  });

  it('renders the «Как это работает» and «Возможности» sections', () => {
    render(<LandingPage locale="ru" />);

    expect(screen.getByRole('heading', { name: /Как это работает/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Возможности/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Каналы и ветки/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Интеграция с GitHub/ })).toBeInTheDocument();
  });

  it('offers the login and registration entry points', () => {
    render(<LandingPage locale="ru" />);

    expect(screen.getAllByRole('link', { name: /Войти/ }).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: /Регистрация/ })).toHaveAttribute('href', '/register');
  });
});

describe('LandingPage in English', () => {
  afterEach(() => {
    document.documentElement.lang = '';
  });

  it('renders every section in English', () => {
    render(<LandingPage locale="en" />);

    expect(
      screen.getByRole('heading', {
        level: 1,
        name: 'Discussions, tasks and code — all in one place',
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'How it works' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Features' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'GitHub integration' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Sign up' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('link', { name: 'Log in' }).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: 'Sign up' })).toHaveAttribute('href', '/register');
    expect(screen.getByRole('button', { name: 'Color theme' })).toBeInTheDocument();
  });

  it('leaves no Russian text on the English page', () => {
    const { container } = render(<LandingPage locale="en" />);

    // The switcher's «Русский» is the one Russian word, by design: each language is named in itself.
    const switcher = screen.getByRole('group', { name: 'Language' });
    const text = container.textContent.replace(switcher.textContent, '');
    expect(text).not.toMatch(/[а-яё]/i);
  });

  it('sets <html lang> for a client-side navigation and restores it on leave', () => {
    document.documentElement.lang = 'ru';
    const { unmount } = render(<LandingPage locale="en" />);

    expect(document.documentElement.lang).toBe('en');
    unmount();
    expect(document.documentElement.lang).toBe('ru');
  });

  it('puts the language switcher in the header', () => {
    render(<LandingPage locale="en" />);

    const header = screen.getByRole('banner');
    expect(within(header).getByRole('group', { name: 'Language' })).toBeInTheDocument();
  });
});
