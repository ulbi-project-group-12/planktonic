import { screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { renderWithIntl } from '@/shared/lib/testing';
import { SAME_HOST_LINKS } from '../model/links';
import { LandingPage } from './landing-page';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

describe('LandingPage in English (the default)', () => {
  it('renders every section in English', () => {
    renderWithIntl(<LandingPage />);

    expect(
      screen.getByRole('heading', {
        level: 1,
        name: 'Discussions, tasks and code — all in one place',
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'How it works' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Features' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Available now' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Coming soon' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Sign up' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('link', { name: 'Log in' }).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: 'Sign up' })).toHaveAttribute('href', '/register');
    expect(
      within(screen.getByRole('contentinfo')).getByRole('link', { name: 'Privacy policy' }),
    ).toHaveAttribute('href', '/privacy');
    // The theme switch lives only in the app; the landing follows the system theme (UL-584).
    expect(screen.queryByRole('button', { name: 'Color theme' })).not.toBeInTheDocument();
  });

  it('offers only the sign-in while registration is closed (UL-962)', () => {
    renderWithIntl(<LandingPage links={{ ...SAME_HOST_LINKS, register: null }} />);

    expect(screen.queryByRole('button', { name: 'Sign up' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Sign up' })).not.toBeInTheDocument();
    // The header, the hero, the closing section and the footer.
    expect(screen.getAllByRole('link', { name: 'Log in' })).toHaveLength(4);
  });

  it('leaves no Russian text on the English page', () => {
    const { container } = renderWithIntl(<LandingPage />);

    // The switcher's «Русский» is the one Russian word, by design: each language is named in itself.
    const switcher = screen.getByRole('group', { name: 'Language' });
    const text = container.textContent.replace(switcher.textContent, '');
    expect(text).not.toMatch(/[а-яё]/i);
  });

  it('puts the language switcher in the header, returning to the landing', () => {
    renderWithIntl(<LandingPage />);

    const switcher = within(screen.getByRole('banner')).getByRole('group', { name: 'Language' });
    expect(within(switcher).getByRole('link', { name: 'Русский' })).toHaveAttribute(
      'href',
      '/set-locale?locale=ru&returnTo=%2F',
    );
  });
});

describe('LandingPage in Russian', () => {
  it('renders the hero with the promise and the main call to action', () => {
    renderWithIntl(<LandingPage />, { locale: 'ru' });

    expect(
      screen.getByRole('heading', { level: 1, name: /Обсуждения, задачи и код/ }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Зарегистрироваться/ }).length).toBeGreaterThan(0);
  });

  it('renders the «Как это работает» and «Возможности» sections', () => {
    renderWithIntl(<LandingPage />, { locale: 'ru' });

    expect(screen.getByRole('heading', { name: /Как это работает/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Возможности/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Уже работает' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Скоро' })).toBeInTheDocument();
  });

  it('lists only live features under «Уже работает»', () => {
    renderWithIntl(<LandingPage />, { locale: 'ru' });

    const live = screen.getByRole('list', { name: 'Уже работает' });
    for (const title of ['Каналы', 'Личные сообщения', 'Вход и защита']) {
      expect(within(live).getByRole('heading', { name: title })).toBeInTheDocument();
    }
    expect(within(live).queryByText('Скоро')).not.toBeInTheDocument();
    expect(live).not.toHaveTextContent(/GitHub-интеграц|Канбан|Задачи из сообщений|ИИ/);
  });

  it('marks every unbuilt feature as «Скоро»', () => {
    renderWithIntl(<LandingPage />, { locale: 'ru' });

    const soon = screen.getByRole('list', { name: 'Скоро' });
    const cards = within(soon).getAllByRole('listitem');
    expect(cards.map((card) => within(card).getByRole('heading').textContent)).toEqual([
      'Ветки обсуждений',
      'Задачи из сообщений',
      'Канбан проекта',
      'Интеграция с GitHub',
      'Асинхронные стендапы',
      'ИИ-помощник',
    ]);
    for (const card of cards) {
      expect(within(card).getByText('Скоро')).toBeInTheDocument();
    }
  });

  it('keeps the hero lead and the steps free of unbuilt features', () => {
    const { container } = renderWithIntl(<LandingPage />, { locale: 'ru' });

    // The lead may name the roadmap only after «Скоро».
    const lead = container.querySelector('h1 + p')?.textContent ?? '';
    const [now] = lead.split('Скоро');
    expect(now).not.toMatch(/задач|канбан|GitHub|ветк/i);

    const steps = within(screen.getByRole('list', { name: 'Как это работает' })).getAllByRole(
      'listitem',
    );
    expect(steps.map((step) => within(step).getByRole('heading').textContent)).toEqual([
      'Создайте пространство',
      'Пригласите команду',
      'Обсуждайте в каналах',
      'Пишите лично',
    ]);
  });

  it('offers the login and registration entry points', () => {
    renderWithIntl(<LandingPage />, { locale: 'ru' });

    expect(screen.getAllByRole('link', { name: /Войти/ }).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: /Регистрация/ })).toHaveAttribute('href', '/register');
    expect(screen.getByRole('link', { name: 'Русский' })).toHaveAttribute('aria-current', 'true');
  });
});

describe('LandingPage on its own host', () => {
  // Created per test, after the MSW server wrapped fetch, so the spy sees every request.
  let fetchSpy: MockInstance<typeof fetch>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('links every entry point to the app host and does not ask for a session', () => {
    const login = 'https://app.example.com/workspaces';
    const register = 'https://app.example.com/register';
    const privacy = 'https://app.example.com/privacy';
    renderWithIntl(<LandingPage links={{ login, register, privacy, external: true }} />);

    const hrefs = (name: string) =>
      screen.getAllByRole('link', { name }).map((link) => link.getAttribute('href'));
    // The header, the hero and the footer; the sign-up is also in the closing section.
    expect(hrefs('Log in')).toEqual([login, login, login]);
    expect(hrefs('Sign up')).toEqual([register, register, register, register]);
    expect(hrefs('Privacy policy')).toEqual([privacy]);
    expect(screen.queryByRole('button', { name: 'Sign up' })).not.toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
