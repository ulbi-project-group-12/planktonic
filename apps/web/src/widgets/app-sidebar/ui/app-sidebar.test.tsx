import type { ReactElement } from 'react';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHANNEL_REMOVED_EVENT, CHANNEL_UPDATED_EVENT } from '@app/contracts';
import { subscribeToChannelAccess } from '@/entities/channel';
import { server } from '@/shared/api-mocks-node';
import {
  type AppSocket,
  ensureSessionHandlers,
  getWorkspaceGetBySlugQueryKey,
  sessionStore,
} from '@/shared/api';
import { renderWithApi, type RenderWithApiOptions } from '@/shared/lib/testing';
import { AppSidebar } from './app-sidebar';

// These tests assert the Russian texts; English has its own cases.
const renderRu = (ui: ReactElement, options: RenderWithApiOptions = {}) =>
  renderWithApi(ui, { locale: 'ru', ...options });

let pathname = '/workspaces';
let params: { workspaceSlug?: string } = { workspaceSlug: undefined };

const push = vi.fn();

vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useParams: () => params,
  useRouter: () => ({ push }),
}));

function postWorkspace(body: unknown): Promise<Response> {
  return fetch('http://api.example.invalid/api/workspaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function postProject(slug: string, body: unknown): Promise<Response> {
  return fetch(`http://api.example.invalid/api/workspaces/${slug}/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

afterEach(() => {
  params = { workspaceSlug: undefined };
  sessionStore.setState({ accessToken: undefined });
});

describe('AppSidebar', () => {
  // jsdom has no layout: e2e/tests/long-sidebar.spec.ts measures what this class is for.
  it('keeps the hidden texts of its entries inside its own scroll box', () => {
    renderRu(<AppSidebar />);
    expect(screen.getByRole('navigation')).toHaveClass('relative', 'overflow-y-auto');
  });

  it('links to a direct message by the other participant’s name', async () => {
    const channelId = '019a8f00-0000-7000-8000-000000000004';
    params = { workspaceSlug: 'nav-team' };
    pathname = `/workspaces/nav-team/channels/${channelId}`;
    server.use(
      http.get('*/api/workspaces/nav-team/direct-messages', () =>
        HttpResponse.json([
          {
            channelId,
            peer: { name: 'Maria', active: true },
            lastReadSeq: '0',
            unreadCount: 0,
            mentionCount: 0,
          },
        ]),
      ),
    );
    renderRu(<AppSidebar />);

    const section = screen.getByRole('region', { name: 'Личные сообщения' });
    const link = await within(section).findByRole('link', { name: 'Maria' });
    expect(link).toHaveAttribute('href', pathname);
    expect(link).toHaveAttribute('aria-current', 'page');
  });

  it('shows whether the direct-message peer is online (UL-239)', async () => {
    const online = '019a8f00-0000-7000-8000-000000000006';
    const offline = '019a8f00-0000-7000-8000-000000000007';
    params = { workspaceSlug: 'nav-team' };
    pathname = '/workspaces/nav-team';
    server.use(
      http.get('*/api/workspaces/nav-team/direct-messages', () =>
        HttpResponse.json([
          {
            channelId: '019a8f00-0000-7000-8000-000000000008',
            peer: { userId: online, name: 'Maria', active: true },
            lastReadSeq: '0',
            unreadCount: 0,
            mentionCount: 0,
          },
          {
            channelId: '019a8f00-0000-7000-8000-000000000009',
            peer: { userId: offline, name: 'Boris', active: true },
            lastReadSeq: '0',
            unreadCount: 0,
            mentionCount: 0,
          },
        ]),
      ),
      http.get('*/api/workspaces/nav-team/presence', () =>
        HttpResponse.json({ onlineUserIds: [online] }),
      ),
    );
    renderRu(<AppSidebar />);

    const section = screen.getByRole('region', { name: 'Личные сообщения' });
    const dot = (name: string) =>
      within(section).getByRole('link', { name }).querySelector('[data-slot="avatar-presence"]');
    await waitFor(() => {
      expect(dot('Maria')).toHaveAttribute('title', 'В сети');
    });
    expect(dot('Boris')).toHaveAttribute('title', 'Не в сети');
  });

  it('links to a group by the other participants’ names in the direct messages section', async () => {
    const channelId = '019a8f00-0000-7000-8000-000000000004';
    params = { workspaceSlug: 'nav-team' };
    pathname = `/workspaces/nav-team/channels/${channelId}`;
    server.use(
      http.get('*/api/workspaces/nav-team/group-conversations', () =>
        HttpResponse.json([
          {
            channelId,
            participants: [
              { userId: '019a8f00-0000-7000-8000-000000000005', name: 'Maria', active: true },
              { userId: '019a8f00-0000-7000-8000-000000000006', name: 'Boris', active: true },
            ],
            lastReadSeq: '0',
            unreadCount: 0,
            mentionCount: 0,
          },
        ]),
      ),
    );
    renderRu(<AppSidebar />);

    const section = screen.getByRole('region', { name: 'Личные сообщения' });
    const link = await within(section).findByRole('link', { name: 'Maria, Boris' });
    expect(link).toHaveAttribute('href', pathname);
    expect(link).toHaveAttribute('aria-current', 'page');
  });

  it('renders the workspace switcher and navigation', () => {
    pathname = '/workspaces';
    renderRu(<AppSidebar />);
    expect(screen.getByRole('complementary', { name: 'Боковая панель' })).toBeInTheDocument();
    expect(
      screen.getByRole('navigation', { name: 'Навигация по пространству' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Все пространства/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('marks the active nav item', () => {
    pathname = '/settings/profile';
    renderRu(<AppSidebar />);
    expect(screen.getByRole('link', { name: /Все пространства/ })).not.toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('links to "My work" and marks it active on its page only (UL-310)', () => {
    params = { workspaceSlug: 'nav-team' };
    pathname = '/workspaces/nav-team/my-work';
    const { unmount } = renderRu(<AppSidebar />);
    const link = screen.getByRole('link', { name: 'Моя работа' });
    expect(link).toHaveAttribute('href', '/workspaces/nav-team/my-work');
    expect(link).toHaveAttribute('aria-current', 'page');
    unmount();

    pathname = '/workspaces/nav-team';
    renderRu(<AppSidebar />);
    expect(screen.getByRole('link', { name: 'Моя работа' })).not.toHaveAttribute('aria-current');
  });

  it('disables workspace sections when no workspace is selected', () => {
    pathname = '/workspaces';
    renderRu(<AppSidebar />);
    expect(screen.getByText('Проекты').closest('[aria-disabled]')).toBeInTheDocument();
    expect(screen.getByText('Каналы').closest('[aria-disabled]')).toBeInTheDocument();
    expect(screen.getByText('Личные сообщения').closest('[aria-disabled]')).toBeInTheDocument();
    expect(screen.getByText(/Разделы появятся после выбора пространства/)).toBeInTheDocument();
  });

  it('calls onWidthChange within min and max bounds on drag', () => {
    const onWidthChange = vi.fn();
    renderRu(<AppSidebar width={264} onWidthChange={onWidthChange} />);

    const handle = screen.getByRole('separator', { name: 'Ширина боковой панели' });
    fireEvent.pointerDown(handle, { clientX: 264, pointerId: 1 });

    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 500 }));
    expect(onWidthChange).toHaveBeenLastCalledWith(400);

    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 0 }));
    expect(onWidthChange).toHaveBeenLastCalledWith(200);

    fireEvent.pointerUp(window);
  });

  it('exposes the width to assistive technology and stops resizing when the gesture is cancelled', () => {
    const onWidthChange = vi.fn();
    renderRu(<AppSidebar width={264} onWidthChange={onWidthChange} />);

    const handle = screen.getByRole('separator', { name: 'Ширина боковой панели' });
    expect(handle).toHaveAttribute('aria-valuenow', '264');
    expect(handle).toHaveAttribute('aria-valuemin', '200');
    expect(handle).toHaveAttribute('aria-valuemax', '400');

    fireEvent.pointerDown(handle, { clientX: 264, pointerId: 1 });
    window.dispatchEvent(new PointerEvent('pointercancel'));
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 300 }));
    expect(onWidthChange).not.toHaveBeenCalled();
  });

  it('calls onWidthChange with arrow keys within min and max bounds', () => {
    const onWidthChange = vi.fn();
    const { rerender } = renderRu(<AppSidebar width={264} onWidthChange={onWidthChange} />);

    const handle = screen.getByRole('separator', { name: 'Ширина боковой панели' });
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(onWidthChange).toHaveBeenLastCalledWith(280);

    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(onWidthChange).toHaveBeenLastCalledWith(248);

    rerender(<AppSidebar width={200} onWidthChange={onWidthChange} />);
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(onWidthChange).toHaveBeenLastCalledWith(200);

    rerender(<AppSidebar width={400} onWidthChange={onWidthChange} />);
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(onWidthChange).toHaveBeenLastCalledWith(400);
  });
});

describe('project section', () => {
  it('lists the workspace projects and marks the active one', async () => {
    await postWorkspace({ name: 'Nav Team', slug: 'nav-team' });
    await postProject('nav-team', { name: 'Web App', key: 'WEB' });
    await postProject('nav-team', { name: 'Mobile', key: 'MOB' });
    params = { workspaceSlug: 'nav-team' };
    pathname = '/workspaces/nav-team/projects/WEB';
    renderRu(<AppSidebar />);

    const webLink = await screen.findByRole('link', { name: 'Web App' });
    expect(webLink).toHaveAttribute('href', '/workspaces/nav-team/projects/WEB');
    expect(webLink).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Mobile' })).toHaveAttribute(
      'href',
      '/workspaces/nav-team/projects/MOB',
    );
    expect(screen.getByRole('link', { name: 'Mobile' })).not.toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('shows the create link when the api allows project creation', async () => {
    await postWorkspace({ name: 'Nav Team', slug: 'nav-team' });
    params = { workspaceSlug: 'nav-team' };
    renderRu(<AppSidebar />);

    const createLink = await screen.findByRole('link', { name: 'Создать проект' });
    expect(createLink).toHaveAttribute('href', '/workspaces/nav-team/projects/create');
  });

  it('hides the create link for a caller without the project.create right', async () => {
    await postWorkspace({ name: 'Member Team', slug: 'member-team' });
    await postProject('member-team', { name: 'Only Project', key: 'ONLY' });
    ensureSessionHandlers();
    sessionStore.setState({ accessToken: 'msw-member-token' });
    params = { workspaceSlug: 'member-team' };
    renderRu(<AppSidebar />);

    expect(await screen.findByRole('link', { name: 'Only Project' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Создать проект' })).not.toBeInTheDocument();
  });

  it('tells a caller without the create right that they were not added to a project yet', async () => {
    await postWorkspace({ name: 'Empty Team', slug: 'empty-team' });
    ensureSessionHandlers();
    sessionStore.setState({ accessToken: 'msw-member-token' });
    params = { workspaceSlug: 'empty-team' };
    renderRu(<AppSidebar />);

    expect(await screen.findByText('Вас пока не добавили ни в один проект')).toBeInTheDocument();
    expect(screen.queryByText('Пока нет проектов')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Создать проект' })).not.toBeInTheDocument();
  });

  it('keeps "no projects yet" for a caller who may create one', async () => {
    await postWorkspace({ name: 'Empty Owner Team', slug: 'empty-owner-team' });
    params = { workspaceSlug: 'empty-owner-team' };
    renderRu(<AppSidebar />);

    expect(await screen.findByText('Пока нет проектов')).toBeInTheDocument();
    expect(screen.queryByText('Вас пока не добавили ни в один проект')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Создать проект' })).toBeInTheDocument();
  });

  it('lists the projects in the order the api returns them: by name, not by key', async () => {
    await postWorkspace({ name: 'Order Team', slug: 'order-team' });
    await postProject('order-team', { name: 'Яблоко', key: 'AA' });
    await postProject('order-team', { name: 'beta', key: 'BB' });
    await postProject('order-team', { name: 'Альфа', key: 'CC' });
    params = { workspaceSlug: 'order-team' };
    renderRu(<AppSidebar />);

    await screen.findByRole('link', { name: 'Альфа' });
    const links = within(screen.getByRole('navigation', { name: 'Проекты' }))
      .getAllByRole('link')
      // The "Создать канал" and board links sit next to project rows — they are not project links.
      .filter((link) => !/\/(channels\/create|board)$/.test(link.getAttribute('href') ?? ''));
    expect(links.map((link) => link.textContent)).toEqual(['Альфа', 'Яблоко', 'beta']);
  });

  it('links each project to its board (UL-293)', async () => {
    await postWorkspace({ name: 'Board Team', slug: 'board-team' });
    await postProject('board-team', { name: 'Сайт', key: 'WEB' });
    params = { workspaceSlug: 'board-team' };
    renderRu(<AppSidebar />);

    expect(await screen.findByRole('link', { name: 'Доска проекта Сайт' })).toHaveAttribute(
      'href',
      '/workspaces/board-team/projects/WEB/board',
    );
  });

  it('shows the error and retries the request', async () => {
    await postWorkspace({ name: 'Err Team', slug: 'err-team' });
    await postProject('err-team', { name: 'Back Online', key: 'BO' });
    let fail = true;
    server.use(
      http.get('/api/workspaces/err-team/projects', () =>
        fail ? HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }) : undefined,
      ),
    );
    params = { workspaceSlug: 'err-team' };
    renderRu(<AppSidebar />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось загрузить проекты');

    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByRole('link', { name: 'Back Online' })).toBeInTheDocument();
  });

  it('shows the disabled stub, not a retry, when the workspace is not found', async () => {
    params = { workspaceSlug: 'no-such-team' };
    renderRu(<AppSidebar />);

    await waitFor(() => {
      expect(screen.queryByRole('status', { name: 'Загружаем проекты' })).not.toBeInTheDocument();
    });
    expect(screen.getByText('Проекты').closest('[aria-disabled]')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Повторить' })).not.toBeInTheDocument();
  });

  it('keeps a long project name on one line with the full name in the title', async () => {
    const name = 'Оченьдлинноеназваниепроектабезпробелов'.repeat(2);
    await postWorkspace({ name: 'Long Team', slug: 'long-team' });
    await postProject('long-team', { name, key: 'LONG' });
    params = { workspaceSlug: 'long-team' };
    renderRu(<AppSidebar />);

    const link = await screen.findByRole('link', { name });
    const label = within(link).getByText(name);
    expect(label).toHaveClass('truncate');
    expect(label).toHaveAttribute('title', name);
  });

  it('keeps the disabled stubs while no workspace is selected', async () => {
    params = { workspaceSlug: undefined };
    pathname = '/workspaces';
    renderRu(<AppSidebar />);
    await waitFor(() => {
      expect(
        screen.queryByRole('region', { name: 'Проекты пространства' }),
      ).not.toBeInTheDocument();
    });
  });
});

describe('channel section', () => {
  async function postChannel(
    slug: string,
    key: string,
    body: Record<string, unknown>,
  ): Promise<{ id: string }> {
    const response = await fetch(
      `http://api.example.invalid/api/workspaces/${slug}/projects/${key}/channels`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
    return (await response.json()) as { id: string };
  }

  it('nests the project channels under it and marks the active one', async () => {
    await postWorkspace({ name: 'Chan Team', slug: 'chan-team' });
    await postProject('chan-team', { name: 'Web App', key: 'WEB' });
    await postProject('chan-team', { name: 'Mobile', key: 'MOB' });
    const general = await postChannel('chan-team', 'WEB', { name: 'общий' });
    await postChannel('chan-team', 'WEB', { name: 'релизы' });
    params = { workspaceSlug: 'chan-team' };
    pathname = `/workspaces/chan-team/channels/${general.id}`;
    renderWithApi(<AppSidebar />);

    const channels = await screen.findByRole('navigation', { name: 'Project channels' });
    expect(within(channels).getByRole('link', { name: /общий/ })).toHaveAttribute(
      'href',
      `/workspaces/chan-team/channels/${general.id}`,
    );
    expect(within(channels).getByRole('link', { name: /общий/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(within(channels).getByRole('link', { name: /релизы/ })).toBeInTheDocument();

    // The channels sit inside the project tree, not in the flat "Channels" stub section.
    const projects = screen.getByRole('navigation', { name: 'Projects' });
    expect(projects.contains(channels)).toBe(true);
    // "Mobile" has no channels: an empty project renders no channel list at all.
    const channelNavs = within(projects).getAllByRole('navigation', {
      name: 'Project channels',
    });
    expect(channelNavs).toHaveLength(1);
  });

  it('shows the channel-create link when the project allows it', async () => {
    await postWorkspace({ name: 'Plus Team', slug: 'plus-team' });
    await postProject('plus-team', { name: 'Web App', key: 'WEB' });
    params = { workspaceSlug: 'plus-team' };
    renderRu(<AppSidebar />);

    const createLink = await screen.findByRole('link', { name: 'Создать канал в Web App' });
    expect(createLink).toHaveAttribute(
      'href',
      '/workspaces/plus-team/projects/WEB/channels/create',
    );
  });

  it('hides the channel-create link when the project answers canCreateChannel: false', async () => {
    await postWorkspace({ name: 'Readonly Team', slug: 'readonly-team' });
    await postProject('readonly-team', { name: 'Web App', key: 'WEB' });
    server.use(
      http.get('/api/workspaces/readonly-team/projects', () =>
        HttpResponse.json([
          {
            id: 'p-1',
            name: 'Web App',
            key: 'WEB',
            description: '',
            canCreateChannel: false,
          },
        ]),
      ),
    );
    params = { workspaceSlug: 'readonly-team' };
    renderRu(<AppSidebar />);

    expect(await screen.findByRole('link', { name: 'Web App' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Создать канал/ })).not.toBeInTheDocument();
  });

  it('removes a private channel from the sidebar after channel:removed', async () => {
    const slug = 'leave-team';
    await postWorkspace({ name: 'Leave Team', slug });
    await postProject(slug, { name: 'Web App', key: 'WEB' });
    const general = await postChannel(slug, 'WEB', { name: 'general' });
    const privateChannel = await postChannel(slug, 'WEB', { name: 'releases', type: 'PRIVATE' });
    const channels = [
      { id: general.id, name: 'general', description: '', type: 'PUBLIC', archivedAt: null },
      {
        id: privateChannel.id,
        name: 'releases',
        description: '',
        type: 'PRIVATE',
        archivedAt: null,
      },
    ];
    let left = false;
    server.use(
      http.get(`*/api/workspaces/${slug}/projects/WEB/channels`, () =>
        HttpResponse.json(left ? [channels[0]] : channels),
      ),
    );
    params = { workspaceSlug: slug };
    pathname = `/workspaces/${slug}/channels/${privateChannel.id}`;
    const { queryClient } = renderWithApi(<AppSidebar />);
    const listeners = new Map<string, (payload: unknown) => void>();
    const socket = {
      on: (event: string, listener: (payload: unknown) => void) => listeners.set(event, listener),
      off: (event: string) => listeners.delete(event),
    } as unknown as Pick<AppSocket, 'on' | 'off'>;
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    try {
      const nav = within(await screen.findByRole('navigation', { name: 'Project channels' }));
      expect(nav.getByRole('link', { name: /releases/ })).toBeInTheDocument();

      left = true;
      listeners.get(CHANNEL_REMOVED_EVENT)?.({ channelIds: [privateChannel.id] });

      await waitFor(() => {
        expect(nav.queryByRole('link', { name: /releases/ })).not.toBeInTheDocument();
      });
      expect(nav.getByRole('link', { name: /general/ })).toBeInTheDocument();
    } finally {
      unsubscribe();
    }
  });

  it('renames a channel and marks it archived in the sidebar after channel:updated', async () => {
    const slug = 'update-team';
    await postWorkspace({ name: 'Update Team', slug });
    await postProject(slug, { name: 'Web App', key: 'WEB' });
    const general = await postChannel(slug, 'WEB', { name: 'general' });
    let patched = false;
    server.use(
      http.get(`*/api/workspaces/${slug}/projects/WEB/channels`, () =>
        HttpResponse.json([
          {
            id: general.id,
            name: patched ? 'general-renamed' : 'general',
            description: '',
            type: 'PUBLIC',
            archivedAt: patched ? '2026-12-05T12:00:00.000Z' : null,
          },
        ]),
      ),
    );
    params = { workspaceSlug: slug };
    const { queryClient } = renderWithApi(<AppSidebar />);
    const listeners = new Map<string, (payload: unknown) => void>();
    const socket = {
      on: (event: string, listener: (payload: unknown) => void) => listeners.set(event, listener),
      off: (event: string) => listeners.delete(event),
    } as unknown as Pick<AppSocket, 'on' | 'off'>;
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    try {
      const nav = within(await screen.findByRole('navigation', { name: 'Project channels' }));
      expect(await nav.findByRole('link', { name: /general/ })).toBeInTheDocument();

      // The channel was renamed and archived elsewhere: the api announces it after the commit.
      patched = true;
      listeners.get(CHANNEL_UPDATED_EVENT)?.({ workspaceSlug: slug, channelId: general.id });

      const link = await nav.findByRole('link', { name: /general-renamed/ });
      expect(await within(link).findByText('Archived')).toBeInTheDocument();
      expect(nav.queryByRole('link', { name: 'general' })).not.toBeInTheDocument();
    } finally {
      unsubscribe();
    }
  });

  it('shows an archive label next to an archived channel', async () => {
    await postWorkspace({ name: 'Archive Team', slug: 'archive-team' });
    await postProject('archive-team', { name: 'Web App', key: 'WEB' });
    const archived = await postChannel('archive-team', 'WEB', { name: 'старое' });
    server.use(
      http.get('/api/workspaces/archive-team/projects/WEB/channels', () =>
        HttpResponse.json([
          {
            id: archived.id,
            name: 'старое',
            description: '',
            type: 'PUBLIC',
            archivedAt: '2026-11-30T12:00:00.000Z',
          },
        ]),
      ),
    );
    params = { workspaceSlug: 'archive-team' };
    renderWithApi(<AppSidebar />, { locale: 'ru' });

    const channels = await screen.findByRole('navigation', { name: 'Каналы проекта' });
    const link = within(channels).getByRole('link', { name: /старое/ });
    expect(link).toBeInTheDocument();
    expect(within(link).getByText('Архив')).toBeInTheDocument();
  });

  it('shows the unread count of each channel and conversation, and nothing at zero (UL-229)', async () => {
    await postWorkspace({ name: 'Unread Team', slug: 'unread-team' });
    await postProject('unread-team', { name: 'Web App', key: 'WEB' });
    const busy = await postChannel('unread-team', 'WEB', { name: 'busy' });
    const quiet = await postChannel('unread-team', 'WEB', { name: 'quiet' });
    const channel = (id: string, name: string, unreadCount: number) => ({
      id,
      name,
      description: '',
      type: 'PUBLIC',
      archivedAt: null,
      lastReadSeq: '0',
      unreadCount,
      mentionCount: 0,
    });
    server.use(
      http.get('/api/workspaces/unread-team/projects/WEB/channels', () =>
        HttpResponse.json([channel(busy.id, 'busy', 120), channel(quiet.id, 'quiet', 0)]),
      ),
      http.get('*/api/workspaces/unread-team/direct-messages', () =>
        HttpResponse.json([
          {
            channelId: '019a8f00-0000-7000-8000-0000000000d1',
            peer: { userId: '019a8f00-0000-7000-8000-000000000004', name: 'Maria', active: true },
            lastReadSeq: '2',
            unreadCount: 3,
            mentionCount: 0,
          },
        ]),
      ),
    );
    params = { workspaceSlug: 'unread-team' };
    renderWithApi(<AppSidebar />);

    const channels = await screen.findByRole('navigation', { name: 'Project channels' });
    // Past 99 the badge says 99+, the exact count is read out.
    const busyLink = within(channels).getByRole('link', { name: 'busy 120 unread messages' });
    expect(within(busyLink).getByText('99+')).toBeInTheDocument();
    const quietLink = within(channels).getByRole('link', { name: 'quiet' });
    expect(quietLink.querySelector('[data-slot="badge"]')).toBeNull();
    const dms = screen.getByRole('region', { name: 'Direct messages' });
    expect(
      await within(dms).findByRole('link', { name: 'Maria 3 unread messages' }),
    ).toBeInTheDocument();
  });

  it('shows unread mentions apart from the unread count, and nothing at zero (UL-236)', async () => {
    await postWorkspace({ name: 'Mention Team', slug: 'mention-team' });
    await postProject('mention-team', { name: 'Web App', key: 'WEB' });
    const named = await postChannel('mention-team', 'WEB', { name: 'named' });
    const plain = await postChannel('mention-team', 'WEB', { name: 'plain' });
    const channel = (id: string, name: string, unreadCount: number, mentionCount: number) => ({
      id,
      name,
      description: '',
      type: 'PUBLIC',
      archivedAt: null,
      lastReadSeq: '0',
      unreadCount,
      mentionCount,
    });
    server.use(
      http.get('/api/workspaces/mention-team/projects/WEB/channels', () =>
        HttpResponse.json([channel(named.id, 'named', 7, 2), channel(plain.id, 'plain', 4, 0)]),
      ),
      http.get('*/api/workspaces/mention-team/direct-messages', () =>
        HttpResponse.json([
          {
            channelId: '019a8f00-0000-7000-8000-0000000000d2',
            peer: { userId: '019a8f00-0000-7000-8000-000000000004', name: 'Maria', active: true },
            lastReadSeq: '2',
            unreadCount: 1,
            mentionCount: 1,
          },
        ]),
      ),
    );
    params = { workspaceSlug: 'mention-team' };
    renderWithApi(<AppSidebar />);

    const channels = await screen.findByRole('navigation', { name: 'Project channels' });
    const namedLink = within(channels).getByRole('link', {
      name: 'named 2 unread mentions 7 unread messages',
    });
    expect(within(namedLink).getByText('@2')).toBeInTheDocument();
    const plainLink = within(channels).getByRole('link', { name: 'plain 4 unread messages' });
    expect(within(plainLink).queryByText(/^@/)).toBeNull();
    const dms = screen.getByRole('region', { name: 'Direct messages' });
    expect(
      await within(dms).findByRole('link', { name: 'Maria 1 unread mention 1 unread message' }),
    ).toBeInTheDocument();
  });

  it('tells quietly when the channel list fails to load', async () => {
    await postWorkspace({ name: 'Chan Err Team', slug: 'chan-err-team' });
    await postProject('chan-err-team', { name: 'Web App', key: 'WEB' });
    server.use(
      http.get('/api/workspaces/chan-err-team/projects/WEB/channels', () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    params = { workspaceSlug: 'chan-err-team' };
    renderRu(<AppSidebar />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось загрузить каналы');
  });

  describe('in English', () => {
    it('names the navigation and the sections without a workspace', () => {
      pathname = '/workspaces';
      renderWithApi(<AppSidebar />);
      expect(screen.getByRole('complementary', { name: 'Sidebar' })).toBeInTheDocument();
      expect(screen.getByRole('navigation', { name: 'Workspace navigation' })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /All workspaces/ })).toBeInTheDocument();
      expect(screen.getByText('Projects').closest('[aria-disabled]')).toBeInTheDocument();
      expect(screen.getByText('Channels').closest('[aria-disabled]')).toBeInTheDocument();
      expect(screen.getByText('Direct messages').closest('[aria-disabled]')).toBeInTheDocument();
      expect(screen.getByText('Sections appear once you choose a workspace')).toBeInTheDocument();
      expect(screen.getByRole('separator', { name: 'Sidebar width' })).toBeInTheDocument();
    });

    it('shows the workspace sections and the project actions', async () => {
      await postWorkspace({ name: 'English Team', slug: 'english-team' });
      await postProject('english-team', { name: 'Web', key: 'WEB' });
      params = { workspaceSlug: 'english-team' };
      renderWithApi(<AppSidebar />);

      expect(screen.getByText('Unread')).toBeInTheDocument();
      expect(screen.getByText('My work')).toBeInTheDocument();
      expect(await screen.findByRole('link', { name: 'Create project' })).toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'Workspace projects' })).toBeInTheDocument();
      expect(
        await screen.findByRole('link', { name: 'Create a channel in Web' }),
      ).toBeInTheDocument();
    });

    it('says "no projects yet" in English', async () => {
      await postWorkspace({ name: 'Empty En Team', slug: 'empty-en-team' });
      params = { workspaceSlug: 'empty-en-team' };
      renderWithApi(<AppSidebar />);
      expect(await screen.findByText('No projects yet')).toBeInTheDocument();
    });
  });
});

describe('settings link (UL-747)', () => {
  it('links an owner to the workspace settings and marks it active', async () => {
    await postWorkspace({ name: 'Settings Team', slug: 'settings-team' });
    params = { workspaceSlug: 'settings-team' };
    pathname = '/workspaces/settings-team/settings';
    renderRu(<AppSidebar />);

    const link = await screen.findByRole('link', { name: 'Настройки пространства' });
    expect(link).toHaveAttribute('href', '/workspaces/settings-team/settings');
    expect(link).toHaveAttribute('aria-current', 'page');
    // Outside the scrolling nav: the lists that load there must not move it (UL-836).
    expect(
      screen.getByRole('navigation', { name: 'Навигация по пространству' }),
    ).not.toContainElement(link);
  });

  it('hides the settings link from a member', async () => {
    await postWorkspace({ name: 'Member Team', slug: 'member-team' });
    ensureSessionHandlers();
    sessionStore.setState({ accessToken: 'msw-member-token' });
    params = { workspaceSlug: 'member-team' };
    const { queryClient } = renderRu(<AppSidebar />);

    await waitFor(() => {
      expect(queryClient.getQueryState(getWorkspaceGetBySlugQueryKey('member-team'))?.status).toBe(
        'success',
      );
    });
    expect(screen.queryByRole('link', { name: 'Настройки пространства' })).not.toBeInTheDocument();
  });
});
