import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithIntl } from '@/shared/lib/testing';
import { resetPendingLocaleRefresh } from '../model/use-apply-profile-locale';
import { ProfileLocaleSync } from './profile-locale-sync';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

function cookie(name: string): string | undefined {
  return document.cookie
    .split(';')
    .map((part) => part.trim().split('='))
    .find(([key]) => key === name)?.[1];
}

describe('ProfileLocaleSync (UL-451)', () => {
  beforeEach(() => {
    refresh.mockReset();
    resetPendingLocaleRefresh();
    for (const name of ['locale', 'profile_locale']) {
      document.cookie = `${name}=; Path=/; Max-Age=0`;
    }
  });

  it('puts the saved language first and re-renders a page shown in another one', () => {
    document.cookie = 'locale=en; Path=/';
    renderWithIntl(<ProfileLocaleSync locale="ru" />, { locale: 'en' });

    expect(cookie('profile_locale')).toBe('ru');
    expect(cookie('locale')).toBe('ru');
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('switches a tab still in another language even when another tab wrote the cookies', () => {
    // Tab A saved Russian: both cookies already say so. This tab still renders English.
    document.cookie = 'profile_locale=ru; Path=/';
    document.cookie = 'locale=ru; Path=/';
    renderWithIntl(<ProfileLocaleSync locale="ru" />, { locale: 'en' });

    expect(refresh).toHaveBeenCalledOnce();
  });

  it('only mirrors it when the page is already in that language', () => {
    renderWithIntl(<ProfileLocaleSync locale="ru" />, { locale: 'ru' });

    expect(cookie('profile_locale')).toBe('ru');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('settles: a second render with the same language changes nothing', () => {
    const { rerender } = renderWithIntl(<ProfileLocaleSync locale="ru" />, { locale: 'en' });
    rerender(<ProfileLocaleSync locale="ru" />);

    expect(refresh).toHaveBeenCalledOnce();
  });

  it('drops a previous account’s language when this one has none saved', () => {
    document.cookie = 'profile_locale=ru; Path=/';
    document.cookie = 'locale=ru; Path=/';
    renderWithIntl(<ProfileLocaleSync locale={null} />, { locale: 'ru' });

    expect(cookie('profile_locale')).toBeUndefined();
    // The switcher's cookie keeps the language on screen.
    expect(cookie('locale')).toBe('ru');
    expect(refresh).not.toHaveBeenCalled();
  });
});
