import type { ReactElement } from 'react';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { sessionStore } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, type RenderWithApiOptions } from '@/shared/lib/testing';
import { AppHeader } from './app-header';

// These tests assert the Russian texts; English has its own cases.
const renderRu = (ui: ReactElement, options: RenderWithApiOptions = {}) =>
  renderWithApi(ui, { locale: 'ru', ...options });

const push = vi.fn();

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push }),
  useParams: () => ({}),
  usePathname: () => '/workspaces/acme',
}));

// The unsent task edits of the session are dropped with its cache (UL-817).
const clearPendingTaskEdits = vi.hoisted(() => vi.fn());
vi.mock('@/entities/task', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/entities/task')>()),
  clearPendingTaskEdits,
}));

describe('AppHeader', () => {
  beforeEach(() => {
    push.mockClear();
    document.documentElement.classList.remove('dark');
    localStorage.removeItem('theme');
  });

  it('shows the product logo and name', () => {
    renderRu(<AppHeader onOpenMobileSidebar={vi.fn()} />);
    // The mark is decorative: the name stays the link's accessible name.
    const home = screen.getByRole('link', { name: PRODUCT_DISPLAY_NAME });
    expect(home.querySelector('[data-slot="brand-mark"]')).toHaveAttribute('aria-hidden', 'true');
  });

  it('shows a skeleton while the user is loading', () => {
    renderRu(<AppHeader onOpenMobileSidebar={vi.fn()} />);
    expect(screen.getByLabelText(/Загрузка меню пользователя/)).toBeInTheDocument();
  });

  it('shows the current user name once loaded', async () => {
    renderRu(<AppHeader onOpenMobileSidebar={vi.fn()} />);
    expect(await screen.findByText('Ada')).toBeInTheDocument();
  });

  it('navigates to profile settings', async () => {
    const user = userEvent.setup();
    renderRu(<AppHeader onOpenMobileSidebar={vi.fn()} />);
    await user.click(await screen.findByText('Ada'));
    await user.click(screen.getByRole('menuitem', { name: /Настройки профиля/ }));
    expect(push).toHaveBeenCalledWith('/settings/profile');
  });

  it('navigates to the notification settings', async () => {
    const user = userEvent.setup();
    renderRu(<AppHeader onOpenMobileSidebar={vi.fn()} />);
    await user.click(await screen.findByText('Ada'));
    await user.click(screen.getByRole('menuitem', { name: /Уведомления/ }));
    expect(push).toHaveBeenCalledWith('/settings/notifications');
  });

  it('navigates to the devices settings', async () => {
    const user = userEvent.setup();
    renderRu(<AppHeader onOpenMobileSidebar={vi.fn()} />);
    await user.click(await screen.findByText('Ada'));
    await user.click(screen.getByRole('menuitem', { name: /Устройства/ }));
    expect(push).toHaveBeenCalledWith('/settings/devices');
  });

  it('opens the theme switcher and applies the selected theme', async () => {
    const user = userEvent.setup();
    renderRu(<AppHeader onOpenMobileSidebar={vi.fn()} />);
    await screen.findByText('Ada');

    await user.click(screen.getByRole('button', { name: /Тема оформления/ }));
    await user.click(screen.getByRole('menuitem', { name: /Тёмная/ }));

    expect(localStorage.getItem('theme')).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
  });

  it('forgets the access token and clears the query cache on logout', async () => {
    const logout = Promise.withResolvers<Response>();
    server.use(http.post('*/api/auth/logout', () => logout.promise));
    const user = userEvent.setup();
    sessionStore.setState({ accessToken: 'token' });
    const { queryClient } = renderRu(<AppHeader onOpenMobileSidebar={vi.fn()} />);
    queryClient.setQueryData(['test'], 'value');

    try {
      await user.click(await screen.findByText('Ada'));
      await user.click(screen.getByRole('menuitem', { name: /Выйти/ }));

      expect(queryClient.getQueryData(['test'])).toBeUndefined();
      expect(clearPendingTaskEdits).toHaveBeenCalledWith(queryClient);
    } finally {
      logout.resolve(HttpResponse.json({}));
    }

    await waitFor(() => {
      expect(sessionStore.getState().accessToken).toBeUndefined();
    });
  });

  it('closes the user dropdown with Escape', async () => {
    const user = userEvent.setup();
    renderRu(<AppHeader onOpenMobileSidebar={vi.fn()} />);
    await user.click(await screen.findByText('Ada'));
    expect(screen.getByRole('menuitem', { name: /Выйти/ })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('menuitem', { name: /Выйти/ })).not.toBeInTheDocument();
    });
  });

  it('closes the theme dropdown with Escape', async () => {
    const user = userEvent.setup();
    renderRu(<AppHeader onOpenMobileSidebar={vi.fn()} />);
    await screen.findByText('Ada');

    await user.click(screen.getByRole('button', { name: /Тема оформления/ }));
    expect(screen.getByRole('menuitem', { name: /Как в системе/ })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('menuitem', { name: /Как в системе/ })).not.toBeInTheDocument();
    });
  });

  it('opens the mobile sidebar from the burger button', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    renderRu(<AppHeader onOpenMobileSidebar={onOpen} />);
    await user.click(screen.getByRole('button', { name: /Открыть меню/ }));
    expect(onOpen).toHaveBeenCalled();
  });

  describe('in English', () => {
    it('labels the menus and their items', async () => {
      const user = userEvent.setup();
      renderWithApi(<AppHeader onOpenMobileSidebar={vi.fn()} />);
      expect(screen.getByRole('button', { name: 'Open menu' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Choose a workspace' })).toBeInTheDocument();
      expect(screen.getByLabelText('Loading the user menu')).toBeInTheDocument();

      await user.click(await screen.findByRole('button', { name: 'User menu Ada' }));
      expect(screen.getByRole('menuitem', { name: 'Profile settings' })).toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: 'Devices' })).toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: 'Sign out' })).toBeInTheDocument();
    });

    it('labels the theme switch', async () => {
      const user = userEvent.setup();
      renderWithApi(<AppHeader />);
      await user.click(screen.getByRole('button', { name: 'Color theme' }));
      expect(screen.getByRole('menuitem', { name: 'Light' })).toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: 'Dark' })).toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: 'System' })).toBeInTheDocument();
    });
  });

  it('offers the language switch, back to the current page', () => {
    renderWithApi(<AppHeader />);
    const language = screen.getByRole('group', { name: 'Language' });
    expect(within(language).getByRole('link', { name: 'English' })).toHaveAttribute(
      'aria-current',
      'true',
    );
    expect(within(language).getByRole('link', { name: 'Русский' })).toHaveAttribute(
      'href',
      '/set-locale?locale=ru&returnTo=%2Fworkspaces%2Facme',
    );
  });

  it('names the language switch in Russian for a Russian reader', () => {
    renderRu(<AppHeader />);
    const language = screen.getByRole('group', { name: 'Язык' });
    expect(within(language).getByRole('link', { name: 'Русский' })).toHaveAttribute(
      'aria-current',
      'true',
    );
  });
});
