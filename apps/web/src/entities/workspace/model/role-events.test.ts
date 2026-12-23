import { QueryObserver } from '@tanstack/react-query';
import { WORKSPACE_CHANGED_EVENT } from '@app/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  type AppSocket,
  createQueryClient,
  getChannelGetByIdQueryKey,
  getInviteListQueryKey,
  getProjectGetByKeyQueryKey,
  getProjectListQueryKey,
  getStandupGetSettingsQueryKey,
  getTaskListQueryKey,
  getWorkspaceGetBySlugQueryKey,
  getWorkspaceListMembersQueryKey,
} from '@/shared/api';
import { applyWorkspaceChanged, subscribeToWorkspaceChanges } from './role-events';

const connection = vi.hoisted(() => ({ tasks: new Set<() => Promise<void>>() }));
vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/shared/api')>()),
  registerCatchUp: (task: () => Promise<void>) => {
    connection.tasks.add(task);
    return () => connection.tasks.delete(task);
  },
  runCatchUp: (task: () => Promise<void>) => task(),
}));

const role = { workspaceSlug: 'team', kind: 'role', at: '2026-12-23T10:00:00.000Z' };
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  connection.tasks.clear();
});

/** An observed query whose every read is answered by hand. */
function open(queryClient: ReturnType<typeof createQueryClient>, queryKey: readonly unknown[]) {
  const answers: { resolve: (data: unknown) => void; reject: (error: Error) => void }[] = [];
  const queryFn = vi.fn(() => new Promise((resolve, reject) => answers.push({ resolve, reject })));
  stops.push(
    new QueryObserver(queryClient, { queryKey, queryFn, retry: false }).subscribe(() => undefined),
  );
  return { queryFn, answers, state: () => queryClient.getQueryState(queryKey) };
}

async function loaded(
  queryClient: ReturnType<typeof createQueryClient>,
  queryKey: readonly unknown[],
) {
  const query = open(queryClient, queryKey);
  query.answers[0]!.resolve('old');
  await vi.waitFor(() => {
    expect(query.state()?.data).toBe('old');
  });
  return query;
}

describe('applyWorkspaceChanged', () => {
  it('reads again what the role decides, keeps the data meanwhile, and leaves the rest', async () => {
    const queryClient = createQueryClient({ retry: false });
    const affected = await Promise.all(
      [
        getWorkspaceGetBySlugQueryKey('team'),
        getWorkspaceListMembersQueryKey('team'),
        getInviteListQueryKey('team'),
        getProjectListQueryKey('team'),
        getProjectGetByKeyQueryKey('team', 'WEB'),
        getStandupGetSettingsQueryKey('team', 'WEB'),
        getChannelGetByIdQueryKey('team', 'c1'),
      ].map((key) => loaded(queryClient, key)),
    );
    const untouched = await Promise.all(
      [getWorkspaceGetBySlugQueryKey('other'), getTaskListQueryKey('team', 'WEB')].map((key) =>
        loaded(queryClient, key),
      ),
    );

    void applyWorkspaceChanged(queryClient, role);
    await vi.waitFor(() => {
      for (const query of affected) expect(query.queryFn).toHaveBeenCalledTimes(2);
    });
    for (const query of affected) expect(query.state()?.data).toBe('old');
    for (const query of untouched) expect(query.queryFn).toHaveBeenCalledTimes(1);
  });

  it('does not let a first load sent before the change bring the old role', async () => {
    const queryClient = createQueryClient({ retry: false });
    const workspace = open(queryClient, getWorkspaceGetBySlugQueryKey('team'));
    void applyWorkspaceChanged(queryClient, role);
    await vi.waitFor(() => {
      expect(workspace.queryFn).toHaveBeenCalledTimes(2);
    });
    workspace.answers[1]!.resolve('new');
    workspace.answers[0]!.resolve('old');
    await vi.waitFor(() => {
      expect(workspace.state()).toMatchObject({ data: 'new', fetchStatus: 'idle' });
    });
  });

  it('reads only the workspace after a removal, and not when it is known to be gone', async () => {
    const queryClient = createQueryClient({ retry: false });
    const workspace = await loaded(queryClient, getWorkspaceGetBySlugQueryKey('team'));
    const members = await loaded(queryClient, getWorkspaceListMembersQueryKey('team'));
    const removed = { ...role, kind: 'removed' };
    void applyWorkspaceChanged(queryClient, removed);
    await vi.waitFor(() => {
      expect(workspace.queryFn).toHaveBeenCalledTimes(2);
    });
    workspace.answers[1]!.reject(new ApiError(404, { code: 'workspace.not_found' }));
    await vi.waitFor(() => {
      expect(workspace.state()?.status).toBe('error');
    });

    await applyWorkspaceChanged(queryClient, removed);
    expect(workspace.queryFn).toHaveBeenCalledTimes(2);
    expect(members.queryFn).toHaveBeenCalledTimes(1);
  });

  it('ignores an invalid payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const queryClient = createQueryClient({ retry: false });
    const workspace = await loaded(queryClient, getWorkspaceGetBySlugQueryKey('team'));
    await applyWorkspaceChanged(queryClient, { workspaceSlug: 'team' });
    expect(workspace.queryFn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe('subscribeToWorkspaceChanges', () => {
  function subscribe(queryClient: ReturnType<typeof createQueryClient>) {
    const listeners = new Map<string, (payload: unknown) => void>();
    const socket = {
      connected: false,
      on: (event: string, listener: (payload: unknown) => void) => listeners.set(event, listener),
      off: (event: string) => listeners.delete(event),
    } as unknown as Pick<AppSocket, 'on' | 'off' | 'connected'>;
    const stop = subscribeToWorkspaceChanges(queryClient, socket);
    return {
      emit: (payload: unknown) => listeners.get(WORKSPACE_CHANGED_EVENT)?.(payload),
      connect: () => Promise.all([...connection.tasks].map((task) => task())),
      stop,
    };
  }

  it('applies the event, and stops on unsubscribe', async () => {
    const queryClient = createQueryClient({ retry: false });
    const workspace = await loaded(queryClient, getWorkspaceGetBySlugQueryKey('team'));
    const { emit, stop } = subscribe(queryClient);
    emit(role);
    await vi.waitFor(() => {
      expect(workspace.queryFn).toHaveBeenCalledTimes(2);
    });
    stop();
    expect(connection.tasks.size).toBe(0);
    emit(role);
    // The event is handled in microtasks: let them all run.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(workspace.queryFn).toHaveBeenCalledTimes(2);
  });

  it('reads the workspace and its members again on a connect: the event may be lost', async () => {
    const queryClient = createQueryClient({ retry: false });
    const workspace = await loaded(queryClient, getWorkspaceGetBySlugQueryKey('team'));
    const members = await loaded(queryClient, getWorkspaceListMembersQueryKey('team'));
    void subscribe(queryClient).connect();
    await vi.waitFor(() => {
      expect(workspace.queryFn).toHaveBeenCalledTimes(2);
      expect(members.queryFn).toHaveBeenCalledTimes(2);
    });
  });

  it('does not restart a first load on the connect, but reads once more after it', async () => {
    const queryClient = createQueryClient({ retry: false });
    const workspace = open(queryClient, getWorkspaceGetBySlugQueryKey('team'));
    void subscribe(queryClient).connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(workspace.queryFn).toHaveBeenCalledTimes(1);
    workspace.answers[0]!.resolve('old');
    await vi.waitFor(() => {
      expect(workspace.queryFn).toHaveBeenCalledTimes(2);
    });
    expect(workspace.state()?.data).toBe('old');
  });
});
