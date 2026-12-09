import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { renderToString } from 'react-dom/server';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getAuthMeQueryKey, sessionStore, signOut } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { IntlTestProvider, renderWithApi, renderWithIntl } from '@/shared/lib/testing';
import * as toastModule from '@/shared/ui/toast';
import { resetPendingLocaleRefresh } from '../model/use-apply-profile-locale';
import { LocaleSwitcher } from './locale-switcher';

let search = '';
const refresh = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  usePathname: () => '/workspaces/acme',
  useSearchParams: () => new URLSearchParams(search),
  useRouter: () => ({ refresh }),
}));

describe('LocaleSwitcher', () => {
  beforeEach(() => {
    search = '';
    refresh.mockReset();
    sessionStore.setState({ accessToken: undefined, restoreStatus: 'idle' });
    for (const name of ['locale', 'profile_locale']) {
      document.cookie = `${name}=; Path=/; Max-Age=0`;
    }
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

  it('switches a guest language in place, without a navigation that would drop page state', async () => {
    document.cookie = 'profile_locale=en; Path=/';
    const user = userEvent.setup();
    renderWithIntl(<LocaleSwitcher />);

    await user.click(screen.getByRole('link', { name: 'Русский' }));

    const cookies: Record<string, string> = {};
    for (const cookie of document.cookie.split('; ').filter(Boolean)) {
      const [name, ...value] = cookie.split('=');
      if (name) cookies[name] = value.join('=');
    }
    expect(cookies.locale).toBe('ru');
    expect(cookies.profile_locale).toBeUndefined();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('stores the language on screen too, over a choice another tab made, without a refresh', async () => {
    // Another tab switched to Russian after this English page rendered.
    document.cookie = 'locale=ru; Path=/';
    const user = userEvent.setup();
    renderWithIntl(<LocaleSwitcher />);

    await user.click(screen.getByRole('link', { name: 'English' }));

    expect(document.cookie).toContain('locale=en');
    expect(document.cookie).not.toContain('locale=ru');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('refreshes again when the language on screen is picked back before a refresh lands', async () => {
    // `refresh` never re-renders here, so the page stays English: the Russian refresh is pending.
    const user = userEvent.setup();
    renderWithIntl(<LocaleSwitcher />);

    await user.click(screen.getByRole('link', { name: 'Русский' }));
    await user.click(screen.getByRole('link', { name: 'English' }));

    expect(document.cookie).toContain('locale=en');
    expect(refresh).toHaveBeenCalledTimes(2);

    // Back on the language already asked for: nothing new to render.
    await user.click(screen.getByRole('link', { name: 'English' }));
    expect(refresh).toHaveBeenCalledTimes(2);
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

describe('LocaleSwitcher for a signed-in user (UL-451)', () => {
  beforeEach(() => {
    search = '';
    refresh.mockReset();
    resetPendingLocaleRefresh();
    for (const name of ['locale', 'profile_locale']) {
      document.cookie = `${name}=; Path=/; Max-Age=0`;
    }
    sessionStore.setState({ accessToken: 'signed-in-token', restoreStatus: 'done' });
    return () => {
      sessionStore.setState({ accessToken: undefined, restoreStatus: 'idle' });
      vi.restoreAllMocks();
    };
  });

  it('saves the language to the profile and switches the page without leaving it', async () => {
    let patched: unknown;
    server.use(
      http.patch('*/api/users/me', async ({ request }) => {
        patched = await request.json();
        return HttpResponse.json({
          id: '019a8f00-0000-7000-8000-000000000004',
          name: 'Ada',
          email: 'ada@example.com',
          tz: 'Europe/Berlin',
          locale: 'ru',
        });
      }),
    );
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<LocaleSwitcher />);

    // Still a real link (before hydration, or opened in a new tab, it goes to /set-locale).
    const russian = screen.getByRole('link', { name: 'Русский' });
    expect(russian).toHaveAttribute('href', '/set-locale?locale=ru&returnTo=%2Fworkspaces%2Facme');
    await user.click(russian);

    await waitFor(() => {
      expect(refresh).toHaveBeenCalledOnce();
    });
    expect(patched).toEqual({ locale: 'ru' });
    expect(queryClient.getQueryData(getAuthMeQueryKey())).toMatchObject({ locale: 'ru' });
    expect(document.cookie).toContain('profile_locale=ru');
  });

  it('drops an answer that arrives after sign-out (UL-451 review)', async () => {
    // The handler holds its answer until the test releases it; `entered` settles once the PATCH
    // has reached the handler and `answer` is set, so the release cannot come too early.
    let answer!: () => void;
    let entered!: () => void;
    const handlerEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    server.use(
      http.patch(
        '*/api/users/me',
        () =>
          new Promise<Response>((resolve) => {
            answer = () => {
              resolve(
                HttpResponse.json({
                  id: '019a8f00-0000-7000-8000-000000000004',
                  name: 'Ada',
                  email: 'ada@example.com',
                  tz: 'Europe/Berlin',
                  locale: 'ru',
                }),
              );
            };
            entered();
          }),
      ),
    );
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<LocaleSwitcher />);

    await user.click(screen.getByRole('link', { name: 'Русский' }));
    await handlerEntered;
    await signOut();
    answer();

    // That PATCH has finished, onSuccess included: TanStack marks a mutation `success` only after
    // its onSuccess has settled, so whatever the callback was going to write is written by now.
    await waitFor(() => {
      const [mutation, ...others] = queryClient.getMutationCache().getAll();
      expect(others).toHaveLength(0);
      expect(mutation?.state).toMatchObject({
        status: 'success',
        variables: { data: { locale: 'ru' } },
      });
    });
    expect(queryClient.getQueryData(getAuthMeQueryKey())).toBeUndefined();
    expect(document.cookie).not.toContain('profile_locale');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('does nothing for the language already on screen', async () => {
    let calls = 0;
    server.use(
      http.patch('*/api/users/me', () => {
        calls += 1;
        return HttpResponse.json({});
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<LocaleSwitcher />);

    await user.click(screen.getByRole('link', { name: 'English' }));
    expect(calls).toBe(0);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('says so when the profile could not be saved, and stays in the language', async () => {
    server.use(http.patch('*/api/users/me', () => HttpResponse.json({}, { status: 503 })));
    const toast = vi.spyOn(toastModule, 'toast');
    const user = userEvent.setup();
    renderWithApi(<LocaleSwitcher />);

    await user.click(screen.getByRole('link', { name: 'Русский' }));

    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith({
        palette: 'danger',
        title: 'Couldn’t save the language. Try again.',
      });
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(document.cookie).not.toContain('profile_locale');
  });
});
