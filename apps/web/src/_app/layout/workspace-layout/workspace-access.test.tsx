import type { ReactElement } from 'react';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { io } from 'socket.io-client';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { PROJECT_ADDED_EVENT, PROJECT_REMOVED_EVENT } from '@app/contracts';
import {
  createQueryClient,
  getConnectionState,
  ensureSocketSession,
  getWorkspaceGetBySlugQueryKey,
  getWorkspaceGetBySlugQueryOptions,
  registerCatchUp,
  resetConnectionStore,
  resetSocket,
  sessionStore,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, type RenderWithApiOptions } from '@/shared/lib/testing';
import { WorkspaceAccess } from './workspace-access';

// These tests assert the Russian texts; English has its own cases.
const renderRu = (ui: ReactElement, options: RenderWithApiOptions = {}) =>
  renderWithApi(ui, { locale: 'ru', ...options });

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const slug = 'my-team';

vi.mock('next/navigation', () => ({
  usePathname: () => '/workspaces/my-team/settings',
}));

/**
 * A client that already holds the answer of an earlier, successful access check. The answer is
 * older than the client's `staleTime`, so mounting the component checks access again.
 */
function withCachedWorkspace() {
  const queryClient = createQueryClient({ retry: false });
  queryClient.setQueryData(
    getWorkspaceGetBySlugQueryKey(slug),
    { id: '019a8f00-0000-7000-8000-000000000004', name: 'My team', slug },
    { updatedAt: Date.now() - 60 * 60 * 1000 },
  );
  return queryClient;
}

function renderWorkspace() {
  renderRu(<WorkspaceAccess slug={slug}>Workspace content</WorkspaceAccess>);
}

describe('WorkspaceAccess', () => {
  it('shows content once the API grants access', async () => {
    server.use(
      http.get('/api/workspaces/my-team', () =>
        HttpResponse.json({ id: '019a8f00-0000-7000-8000-000000000004', name: 'My team', slug }),
      ),
    );

    renderWorkspace();

    expect(screen.getByRole('status')).toBeVisible();
    expect(screen.queryByText('Workspace content')).not.toBeInTheDocument();
    expect(await screen.findByText('Workspace content')).toBeVisible();
  });

  it('shows the 404 page when the API denies access', async () => {
    server.use(http.get('/api/workspaces/my-team', () => new HttpResponse(null, { status: 404 })));

    renderWorkspace();

    expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
    expect(screen.queryByText('Workspace content')).not.toBeInTheDocument();
  });

  it('shows an error with a retry when the first load fails', async () => {
    server.use(http.get('/api/workspaces/my-team', () => new HttpResponse(null, { status: 500 })));

    renderWorkspace();

    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось загрузить пространство');
    expect(screen.getByRole('button', { name: 'Попробовать ещё раз' })).toBeVisible();
    expect(screen.queryByText('Workspace content')).not.toBeInTheDocument();
  });

  it('keeps an open workspace on screen when a background refetch fails', async () => {
    server.use(http.get('/api/workspaces/my-team', () => new HttpResponse(null, { status: 500 })));
    const key = getWorkspaceGetBySlugQueryKey(slug);

    const { queryClient } = renderRu(
      <WorkspaceAccess slug={slug}>Workspace content</WorkspaceAccess>,
      { queryClient: withCachedWorkspace() },
    );

    await waitFor(() => {
      expect(queryClient.getQueryState(key)?.status).toBe('error');
    });
    expect(screen.getByText('Workspace content')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('closes an open workspace when a refetch answers 404', async () => {
    server.use(http.get('/api/workspaces/my-team', () => new HttpResponse(null, { status: 404 })));

    renderRu(<WorkspaceAccess slug={slug}>Workspace content</WorkspaceAccess>, {
      queryClient: withCachedWorkspace(),
    });

    expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
    expect(screen.queryByText('Workspace content')).not.toBeInTheDocument();
  });

  it('closes an open workspace when a refetch answers 403', async () => {
    server.use(http.get('/api/workspaces/my-team', () => new HttpResponse(null, { status: 403 })));

    renderRu(<WorkspaceAccess slug={slug}>Workspace content</WorkspaceAccess>, {
      queryClient: withCachedWorkspace(),
    });

    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось загрузить пространство');
    expect(screen.queryByText('Workspace content')).not.toBeInTheDocument();
  });

  it.each([403, 404])(
    'leaves the rest of the cache alone when another query answers %i',
    async (status) => {
      server.use(
        http.get('/api/workspaces/my-team', () =>
          HttpResponse.json({ id: '019a8f00-0000-7000-8000-000000000004', name: 'My team', slug }),
        ),
        http.get('/api/workspaces/other-team', () => new HttpResponse(null, { status })),
      );
      const { queryClient } = renderRu(
        <WorkspaceAccess slug={slug}>Workspace content</WorkspaceAccess>,
      );
      expect(await screen.findByText('Workspace content')).toBeVisible();
      const other = getWorkspaceGetBySlugQueryOptions('other-team');
      const cached = {
        id: '019a8f00-0000-7000-8000-000000000005',
        name: 'Other',
        slug: 'other-team',
        role: 'MEMBER' as const,
        canCreateProject: false,
        aiEnabled: true,
      };
      queryClient.setQueryData(other.queryKey, cached);

      await act(() => queryClient.query({ ...other, staleTime: 0 }).catch(() => undefined));

      expect(queryClient.getQueryState(other.queryKey)?.status).toBe('error');
      expect(queryClient.getQueryData(other.queryKey)).toEqual(cached);
      expect(queryClient.getQueryData(getWorkspaceGetBySlugQueryKey(slug))).toBeDefined();
      expect(screen.getByText('Workspace content')).toBeVisible();
    },
  );

  it('stays closed when the page itself writes the workspace after the 404', async () => {
    server.use(http.get('/api/workspaces/my-team', () => new HttpResponse(null, { status: 404 })));
    const queryClient = withCachedWorkspace();
    const key = getWorkspaceGetBySlugQueryKey(slug);
    const cached = queryClient.getQueryData(key);
    renderRu(<WorkspaceAccess slug={slug}>Workspace content</WorkspaceAccess>, { queryClient });
    expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();

    // As the rollback of an optimistic change would: only the server's answer opens it again.
    await act(async () => {
      queryClient.setQueryData(key, cached);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.getByRole('heading', { name: '404' })).toBeVisible();
    expect(screen.queryByText('Workspace content')).not.toBeInTheDocument();
    expect(queryClient.getQueryData(key)).toBeUndefined();
  });

  it('stays closed when a 500 follows the 404', async () => {
    server.use(http.get('/api/workspaces/my-team', () => new HttpResponse(null, { status: 404 })));
    const { queryClient } = renderRu(
      <WorkspaceAccess slug={slug}>Workspace content</WorkspaceAccess>,
      { queryClient: withCachedWorkspace() },
    );
    expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();

    server.use(http.get('/api/workspaces/my-team', () => new HttpResponse(null, { status: 500 })));
    await queryClient.refetchQueries({ queryKey: getWorkspaceGetBySlugQueryKey(slug) });

    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось загрузить пространство');
    expect(screen.queryByText('Workspace content')).not.toBeInTheDocument();
  });

  it('offers sign-in with the address to come back to when the session is missing', async () => {
    server.use(http.get('/api/workspaces/my-team', () => new HttpResponse(null, { status: 401 })));

    renderWorkspace();

    expect(await screen.findByRole('link', { name: /Войдите/ })).toHaveAttribute(
      'href',
      '/login?next=%2Fworkspaces%2Fmy-team%2Fsettings',
    );
    expect(screen.queryByText('Workspace content')).not.toBeInTheDocument();
  });

  it('speaks English by default: loading, then the error with a retry', async () => {
    server.use(http.get('/api/workspaces/my-team', () => new HttpResponse(null, { status: 500 })));

    renderWithApi(<WorkspaceAccess slug={slug}>Workspace content</WorkspaceAccess>);

    expect(screen.getByRole('status')).toHaveTextContent('Loading the workspace…');
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load the workspace.');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
  });
});

describe('WorkspaceAccess and the loss of a project (UL-300)', () => {
  const lost = { workspaceSlug: slug, projectKey: 'WEB', removedAt: '2026-12-22T10:00:00.000Z' };

  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
    resetConnectionStore();
    resetSocket();
  });

  /** The workspace gate around a page with one field, on the app's own socket. */
  function renderPage() {
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const on = (event: string, listener: (payload: unknown) => void) => {
      listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
    };
    const off = (event: string, listener: (payload: unknown) => void) => {
      listeners.get(event)?.delete(listener);
    };
    const transport = {
      on,
      off,
      io: { on: vi.fn(), off: vi.fn() },
      connected: false,
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
    const api = { reads: 0, status: 200, hold: false, answers: [] as (() => void)[] };
    server.use(
      http.get('/api/workspaces/my-team', async () => {
        api.reads += 1;
        // The answer is what the server knew when the read arrived, however late it is sent.
        const { status } = api;
        if (api.hold) await new Promise<void>((resolve) => api.answers.push(resolve));
        return status === 200
          ? HttpResponse.json({ id: '019a8f00-0000-7000-8000-000000000004', name: 'My team', slug })
          : new HttpResponse(null, { status });
      }),
    );
    ensureSocketSession();
    sessionStore.setState({ accessToken: 'token' });
    const page = (
      <WorkspaceAccess slug={slug}>
        <input aria-label="Note" />
      </WorkspaceAccess>
    );
    const { queryClient, unmount } = renderWithApi(page);
    const send = (event: string, payloads: unknown[]) =>
      act(async () => {
        for (const payload of payloads) {
          for (const listener of listeners.get(event) ?? []) listener(payload);
        }
        // One macrotask: a read the event starts is in flight after it.
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    const removeProject = (...payloads: unknown[]) => send(PROJECT_REMOVED_EVENT, payloads);
    const addProject = (...payloads: unknown[]) => send(PROJECT_ADDED_EVENT, payloads);
    const connect = () => send('connect', [undefined]);
    const reconnect = async () => {
      await send('disconnect', ['transport close']);
      await connect();
    };
    return {
      api,
      page,
      queryClient,
      unmount,
      removeProject,
      addProject,
      connect,
      reconnect,
      listeners,
    };
  }

  /** The same, loaded and with unsaved text in the field. */
  async function openPage() {
    const opened = renderPage();
    await userEvent.type(await screen.findByLabelText('Note'), 'draft');
    return opened;
  }

  /** Every state the reader sees from now on, in order, without repeats. */
  function recordStates() {
    const states: string[] = [];
    const record = () => {
      const state = screen.queryByLabelText('Note')
        ? 'page'
        : screen.queryByRole('heading', { name: '404' })
          ? '404'
          : screen.queryByRole('alert')
            ? 'failed'
            : 'loading';
      if (states.at(-1) !== state) states.push(state);
    };
    record();
    const observer = new MutationObserver(record);
    observer.observe(document.body, { childList: true, subtree: true });
    onTestFinished(() => {
      observer.disconnect();
    });
    return states;
  }

  it('closes the open page when the workspace went with the project', async () => {
    const { api, removeProject } = await openPage();
    api.status = 404;

    await removeProject(lost);

    expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
    expect(screen.queryByLabelText('Note')).not.toBeInTheDocument();
  });

  it.each([200, 500])(
    'keeps the open page and its text when the workspace answers %i',
    async (status) => {
      const { api, queryClient, removeProject } = await openPage();
      api.status = status;

      await removeProject(lost);

      await waitFor(() => {
        expect(api.reads).toBe(2);
        expect(queryClient.isFetching()).toBe(0);
      });
      expect(screen.getByLabelText('Note')).toHaveValue('draft');
    },
  );

  it('does not ask about a project of another workspace or a broken event', async () => {
    const { api, queryClient, removeProject } = await openPage();

    await removeProject({ ...lost, workspaceSlug: 'other-team' });
    await removeProject({ workspaceSlug: slug });

    expect(queryClient.isFetching()).toBe(0);
    expect(api.reads).toBe(1);
  });

  it('stops listening when the workspace is left', async () => {
    const { unmount, listeners } = await openPage();
    const sizes = () =>
      [PROJECT_REMOVED_EVENT, PROJECT_ADDED_EVENT].map((event) => listeners.get(event)?.size);
    expect(sizes()).toEqual([1, 1]);

    unmount();

    expect(sizes()).toEqual([0, 0]);
  });

  it.each([
    ['in one go', 50],
    ['one after another', 1],
  ])('closes the page once after 50 lost projects, announced %s', async (_, batch) => {
    const { api, queryClient, removeProject } = await openPage();
    const states = recordStates();
    api.status = 404;
    const events = Array.from({ length: 50 }, (_unused, index) => ({
      ...lost,
      projectKey: `P${String(index)}`,
    }));

    for (let sent = 0; sent < events.length; sent += batch) {
      await removeProject(...events.slice(sent, sent + batch));
    }
    expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
    // The tail of the burst arrives when the page is closed already.
    const { reads } = api;
    await removeProject(lost);
    await removeProject(lost);
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });

    expect(states).toEqual(['page', '404']);
    expect(api.reads).toBe(reads);
  });

  it('does not open the page with a first answer from before the removal', async () => {
    const { api, removeProject } = renderPage();
    api.hold = true;
    await waitFor(() => {
      expect(api.answers).toHaveLength(1);
    });
    const states = recordStates();
    api.status = 404;
    api.hold = false;

    await removeProject(lost);
    api.answers[0]!();

    expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
    expect(api.reads).toBe(2);
    expect(states).toEqual(['loading', '404']);
  });

  it('opens the page again for a person who got the access back', async () => {
    const { api, page, queryClient, unmount, removeProject } = await openPage();
    api.status = 404;
    await removeProject(lost);
    expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();

    unmount();
    api.status = 200;
    renderWithApi(page, { queryClient });

    expect(await screen.findByLabelText('Note')).toBeVisible();
  });

  it('reads a closed page again on a reconnect, for a person who accepted an invitation', async () => {
    const { api, connect, reconnect, removeProject } = await openPage();
    await connect();
    api.status = 404;
    await removeProject(lost);
    expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
    api.status = 200;

    await reconnect();

    expect(await screen.findByLabelText('Note')).toBeVisible();
    expect(api.reads).toBe(3);
  });

  it('does not trust a refusal from before the return that arrives after the reconnect', async () => {
    const { api, connect, reconnect, removeProject, addProject } = await openPage();
    await connect();
    api.status = 404;
    await removeProject(lost);
    expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
    // A read of the closed page is answered by the server before the invitation is accepted.
    api.hold = true;
    await addProject({ workspaceSlug: slug, projectKey: 'WEB' });
    await waitFor(() => {
      expect(api.answers).toHaveLength(1);
    });
    api.status = 200;
    api.hold = false;

    await reconnect();
    api.answers[0]!();

    expect(await screen.findByLabelText('Note')).toBeVisible();
  });

  it('leaves a first load alone on the first connect', async () => {
    const { api, connect } = renderPage();
    api.hold = true;
    await waitFor(() => {
      expect(api.answers).toHaveLength(1);
    });

    await connect();
    api.answers[0]!();

    expect(await screen.findByLabelText('Note')).toBeVisible();
    expect(api.reads).toBe(1);
  });

  it('does not read on the first connect, nor an open page on a reconnect', async () => {
    const { api, queryClient, connect, reconnect } = renderPage();
    api.status = 404;
    expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
    const { reads } = api;
    await connect();
    expect(api.reads).toBe(reads);

    api.status = 200;
    await reconnect();
    expect(await screen.findByLabelText('Note')).toBeVisible();
    await reconnect();
    expect(queryClient.isFetching()).toBe(0);
    expect(api.reads).toBe(reads + 1);
  });

  it('stays syncing until the read that replaced the one of the reconnect is answered', async () => {
    const { api, queryClient, connect, reconnect, removeProject } = await openPage();
    await connect();
    // As the workspace events do on every connect.
    const queryKey = getWorkspaceGetBySlugQueryKey(slug);
    onTestFinished(registerCatchUp(() => queryClient.invalidateQueries({ queryKey })));
    api.hold = true;
    await reconnect();
    await waitFor(() => {
      expect(api.answers).toHaveLength(1);
    });
    api.status = 404;

    await removeProject(lost);
    await waitFor(() => {
      expect(api.answers).toHaveLength(2);
    });
    expect(getConnectionState()).toBe('syncing');
    expect(screen.getByLabelText('Note')).toBeVisible();

    api.answers[1]!();
    expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
    await waitFor(() => {
      expect(getConnectionState()).toBe('connected');
    });
  });

  describe('when a project is added', () => {
    const added = { workspaceSlug: slug, projectKey: 'WEB', addedAt: '2026-12-22T10:05:00.000Z' };

    it('opens the closed page again, without a reload', async () => {
      const { api, removeProject, addProject } = await openPage();
      api.status = 404;
      await removeProject(lost);
      expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
      api.status = 200;

      await addProject(added);

      // A new page: the text typed before the removal is gone with the old one.
      expect(await screen.findByLabelText('Note')).toHaveValue('');
    });

    it('does not close the page with a refusal from before the return', async () => {
      const { api, queryClient, removeProject, addProject } = await openPage();
      const states = recordStates();
      api.status = 404;
      api.hold = true;
      await removeProject(lost);
      await waitFor(() => {
        expect(api.answers).toHaveLength(1);
      });
      api.status = 200;
      api.hold = false;

      await addProject(added);
      api.answers[0]!();

      await waitFor(() => {
        expect(api.reads).toBe(3);
        expect(queryClient.isFetching()).toBe(0);
      });
      expect(states).toEqual(['page']);
      expect(screen.getByLabelText('Note')).toHaveValue('draft');
    });

    it('shows nothing of the workspace until a read succeeds: a 500, then a 200', async () => {
      const { api, removeProject, addProject } = await openPage();
      api.status = 404;
      await removeProject(lost);
      expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
      const states = recordStates();
      api.status = 500;

      // Two at once: the second cancels the read of the first, which puts the older state back.
      await addProject(added, { ...added, projectKey: 'OPS' });

      expect(await screen.findByRole('alert')).toBeVisible();
      expect(states).not.toContain('page');

      api.status = 200;
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByLabelText('Note')).toBeVisible();
    });

    it('reads again when the read of an earlier project:added failed', async () => {
      const { api, removeProject, addProject } = await openPage();
      api.status = 404;
      await removeProject(lost);
      expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
      api.status = 500;
      await addProject(added);
      expect(await screen.findByRole('alert')).toBeVisible();
      api.status = 200;

      await addProject({ ...added, projectKey: 'OPS' });

      expect(await screen.findByLabelText('Note')).toBeVisible();
    });

    it('keeps the refused workspace out when a read started with the 404 is cancelled', async () => {
      const { api, queryClient, removeProject, addProject, listeners } = await openPage();
      api.status = 404;
      // The first event comes in the same tick as the 404, before React has rendered it.
      const unsubscribe = queryClient.getQueryCache().subscribe(({ query }) => {
        if (query.state.error === null) return;
        unsubscribe();
        api.status = 500;
        api.hold = true;
        for (const listener of listeners.get(PROJECT_ADDED_EVENT) ?? []) listener(added);
      });
      onTestFinished(unsubscribe);
      await removeProject(lost);
      await waitFor(() => {
        expect(api.answers).toHaveLength(1);
      });
      api.hold = false;

      // The second one cancels that read, which puts back the state from before it.
      await addProject({ ...added, projectKey: 'OPS' });
      api.answers[0]!();

      expect(await screen.findByRole('alert')).toBeVisible();
      expect(screen.queryByLabelText('Note')).not.toBeInTheDocument();
      expect(queryClient.getQueryData(getWorkspaceGetBySlugQueryKey(slug))).toBeUndefined();
    });

    it('keeps the refused workspace out when an older state of it is put back', async () => {
      const { api, queryClient, removeProject } = await openPage();
      const query = queryClient
        .getQueryCache()
        .find({ queryKey: getWorkspaceGetBySlugQueryKey(slug) })!;
      const before = query.state;
      api.status = 404;
      await removeProject(lost);
      expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
      const states = recordStates();

      // What a cancel does for a read that began before the refusal was in.
      act(() => {
        query.setState(before);
      });
      expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
      api.status = 500;
      await act(() => queryClient.refetchQueries({ queryKey: query.queryKey }));

      expect(await screen.findByRole('alert')).toBeVisible();
      expect(states).not.toContain('page');
    });

    it('does not read an open workspace, or one the event does not name', async () => {
      const { api, queryClient, removeProject, addProject } = await openPage();
      await addProject(added);
      expect(queryClient.isFetching()).toBe(0);
      expect(api.reads).toBe(1);

      api.status = 404;
      await removeProject(lost);
      expect(await screen.findByRole('heading', { name: '404' })).toBeVisible();
      await addProject({ ...added, workspaceSlug: 'other-team' }, { workspaceSlug: slug });

      expect(queryClient.isFetching()).toBe(0);
      expect(api.reads).toBe(2);
    });
  });
});
