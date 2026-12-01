import type { ReactElement } from 'react';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { renderWithApi, type RenderWithApiOptions } from '@/shared/lib/testing';
import { MobileNavDrawer } from './mobile-nav-drawer';

// These tests assert the Russian texts; English has its own cases.
const renderRu = (ui: ReactElement, options: RenderWithApiOptions = {}) =>
  renderWithApi(ui, { locale: 'ru', ...options });

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/workspaces',
  useParams: () => ({}),
  useRouter: () => ({ push: vi.fn() }),
}));

describe('MobileNavDrawer', () => {
  it('renders the sidebar when open', () => {
    renderRu(<MobileNavDrawer open onOpenChange={vi.fn()} />);
    expect(screen.getByRole('complementary', { name: 'Боковая панель' })).toBeInTheDocument();
  });

  it('calls onOpenChange with false when the close button is clicked', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    renderRu(<MobileNavDrawer open onOpenChange={onOpenChange} />);

    await user.click(screen.getByRole('button', { name: /Закрыть меню/ }));
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('closes with Escape', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    renderRu(<MobileNavDrawer open onOpenChange={onOpenChange} />);

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  it('closes when a workspace is selected', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    await fetch('http://api.example.invalid/api/workspaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Alpha Mobile', slug: 'alpha-mobile' }),
    });

    renderRu(<MobileNavDrawer open onOpenChange={onOpenChange} />);

    await user.click(await screen.findByRole('button', { name: /Выберите пространство/ }));
    await user.click(await screen.findByRole('menuitem', { name: /Alpha Mobile/ }));

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('traps focus inside the drawer', async () => {
    const user = userEvent.setup();
    renderRu(<MobileNavDrawer open onOpenChange={vi.fn()} />);

    const closeButton = screen.getByRole('button', { name: /Закрыть меню/ });
    await waitFor(() => expect(closeButton).toHaveFocus());

    await user.tab();
    expect(screen.getByRole('complementary', { name: 'Боковая панель' })).toContainElement(
      document.activeElement as HTMLElement,
    );
  });

  it('names the drawer in English and carries the language switch', () => {
    renderWithApi(<MobileNavDrawer open onOpenChange={vi.fn()} />);
    expect(screen.getByRole('dialog', { name: 'Navigation' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close menu' })).toBeInTheDocument();
    const language = screen.getByRole('group', { name: 'Language' });
    expect(within(language).getByRole('link', { name: 'Русский' })).toHaveAttribute(
      'href',
      '/set-locale?locale=ru&returnTo=%2Fworkspaces',
    );
  });
});
