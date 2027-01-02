import type { ReactElement } from 'react';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { aiOfferedHandler } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, type RenderWithApiOptions } from '@/shared/lib/testing';
import { AppShell } from './app-layout';

// These tests assert the Russian texts; English has its own cases.
const renderRu = (ui: ReactElement, options: RenderWithApiOptions = {}) =>
  renderWithApi(ui, { locale: 'ru', ...options });

let pathname = '/workspaces';
let params: { workspaceSlug?: string } = {};
const push = vi.fn();

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => pathname,
  useRouter: () => ({ push }),
  useParams: () => params,
}));

describe('AppShell', () => {
  // Compile the lazy chunk before the interaction tests: transforming it is machine work, not
  // the behaviour under test, and must not decide whether a one-second query is in time.
  beforeAll(async () => {
    await import('@/widgets/ai-panel');
  });

  const aiSlot = () => document.querySelector('[data-slot="ai-panel-slot"]');

  beforeEach(() => {
    server.use(aiOfferedHandler());
  });

  it('keeps the place of the AI button until its code is there', async () => {
    pathname = '/workspaces';
    params = { workspaceSlug: 'my-team' };
    renderRu(
      <AppShell aiPanel>
        <main>content</main>
      </AppShell>,
    );
    expect(aiSlot() ?? screen.getByRole('button', { name: 'ИИ-помощник' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'ИИ-помощник' })).toBeInTheDocument();
    expect(aiSlot()).not.toBeInTheDocument();
    params = {};
  });

  it.each([
    ['outside a workspace', {}, true],
    ['where the deployment does not offer it', { workspaceSlug: 'my-team' }, undefined],
  ])('has no AI button %s', (_name, current, aiPanel) => {
    pathname = '/workspaces';
    params = current;
    renderRu(
      <AppShell aiPanel={aiPanel}>
        <main>content</main>
      </AppShell>,
    );
    // Neither the button nor its place: the panel is not even asked for.
    expect(screen.queryByRole('button', { name: 'ИИ-помощник' })).not.toBeInTheDocument();
    expect(aiSlot()).not.toBeInTheDocument();
    params = {};
  });

  it('closes the AI panel when the workspace changes', async () => {
    pathname = '/workspaces/my-team';
    params = { workspaceSlug: 'my-team' };
    const shell = (
      <AppShell aiPanel>
        <main>content</main>
      </AppShell>
    );
    const { rerender } = renderRu(shell);
    await userEvent.click(await screen.findByRole('button', { name: 'ИИ-помощник' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    params = { workspaceSlug: 'other-team' };
    rerender(
      <AppShell aiPanel>
        <main>content</main>
      </AppShell>,
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    params = {};
  });

  it('renders the full shell with header, sidebar and main content', () => {
    pathname = '/workspaces/my-team';
    renderRu(
      <AppShell>
        <main>content</main>
      </AppShell>,
    );

    expect(screen.getByRole('banner')).toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'Боковая панель' })).toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveTextContent('content');
  });

  it('shows the connection banner in the content column, outside the header', () => {
    pathname = '/workspaces/my-team';
    renderRu(
      <AppShell>
        <main>content</main>
      </AppShell>,
    );

    const title = screen.getByText('Нет связи');
    expect(title.closest('[role="status"]')).not.toBeNull();
    expect(screen.getByRole('banner')).not.toHaveTextContent('Нет связи');
  });

  it('gives the banner and the page one height budget: the page fills what the banner leaves', () => {
    pathname = '/workspaces/my-team';
    renderRu(
      <AppShell>
        <main>content</main>
      </AppShell>,
    );

    // The connection banner's own region: other widgets can have status regions of their own
    // (the sidebar has one while its projects load), so their order in the document is not stable.
    const status = document.querySelector<HTMLElement>('[data-slot="connection-banner"]');
    if (status === null) throw new Error('no connection banner region');
    const content = screen.getByRole('main').parentElement;
    const column = status.parentElement;
    expect(content?.parentElement).toBe(column);
    expect(column).toHaveClass('flex', 'flex-col', 'min-h-0');
    expect(status).toHaveClass('shrink-0');
    // The page scrolls inside the remaining space, so a full-height page (`h-full`) ends above
    // the fold whether the banner shows or not.
    expect(content).toHaveClass('min-h-0', 'flex-1', 'overflow-auto');
  });

  it('renders the workspaces list without a workspace sidebar', () => {
    pathname = '/workspaces';
    renderRu(
      <AppShell>
        <main>content</main>
      </AppShell>,
    );

    expect(screen.getByRole('banner')).toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: 'Боковая панель' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Открыть меню' })).not.toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveTextContent('content');
  });

  it.each([
    '/workspaces/create',
    '/workspaces/my-team/settings',
    '/workspaces/my-team/projects/create',
  ])('renders head-only shell on %s', (path) => {
    pathname = path;
    renderRu(
      <AppShell>
        <main>content</main>
      </AppShell>,
    );

    expect(screen.getByRole('banner')).toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: 'Боковая панель' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Открыть меню' })).not.toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveTextContent('content');
  });

  it('renders the page inside a single main landmark', () => {
    pathname = '/workspaces/my-team';
    renderRu(
      <AppShell>
        <main>content</main>
      </AppShell>,
    );

    expect(screen.getAllByRole('main')).toHaveLength(1);
  });

  it('does not reopen the mobile drawer after a visit to a page without the sidebar', async () => {
    const user = userEvent.setup();
    // A new element on every call: React skips a re-render of the very same element.
    const page = () => (
      <AppShell>
        <main>content</main>
      </AppShell>
    );
    pathname = '/workspaces/my-team';
    const { rerender } = renderRu(page());

    await user.click(screen.getByRole('button', { name: 'Открыть меню' }));
    expect(screen.getByRole('dialog', { name: 'Навигация' })).toBeInTheDocument();

    pathname = '/workspaces';
    rerender(page());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    pathname = '/workspaces/my-team';
    rerender(page());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
