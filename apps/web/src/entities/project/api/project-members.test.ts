import { QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createQueryClient,
  getChannelListQueryKey,
  getProjectGetByKeyQueryKey,
  getProjectListMemberCandidatesQueryKey,
  getProjectListMembersQueryKey,
  getProjectListQueryKey,
  getTaskListAssigneesQueryKey,
  sessionStore,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, startTestSession } from '@/shared/lib/testing';
import {
  useAddProjectMember,
  useChangeProjectMemberRole,
  useLeaveProject,
  useRemoveProjectMember,
} from './project-members';

const { routerReplaceMock } = vi.hoisted(() => ({ routerReplaceMock: vi.fn() }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: routerReplaceMock, push: vi.fn() }),
}));

const SLUG = 'team';
const KEY = 'WEB';
const USER_ID = '019a8f00-0000-7000-8000-000000000001';

const keysOf = (slug: string, key: string) => [
  getProjectListQueryKey(slug),
  getProjectGetByKeyQueryKey(slug, key),
  getProjectListMembersQueryKey(slug, key),
  getProjectListMemberCandidatesQueryKey(slug, key),
  getChannelListQueryKey(slug, key),
  getTaskListAssigneesQueryKey(slug, key),
];

function setupClient() {
  const queryClient = createQueryClient({ retry: false });
  for (const queryKey of [
    ...keysOf(SLUG, KEY),
    ...keysOf('other-team', KEY),
    ...keysOf('other-team', 'OTHER'),
  ]) {
    queryClient.setQueryData(queryKey, []);
  }
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
  return { queryClient, wrapper };
}

function expectInvalidated(queryClient: ReturnType<typeof createQueryClient>) {
  for (const queryKey of keysOf(SLUG, KEY)) {
    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
  }
  for (const queryKey of [...keysOf('other-team', KEY), ...keysOf('other-team', 'OTHER')]) {
    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
  }
}

const ids = { slug: SLUG, key: KEY };

function useAdd() {
  const { mutateAsync } = useAddProjectMember(SLUG, KEY);
  return () => mutateAsync({ ...ids, data: { userId: USER_ID } });
}

function useRole() {
  const { mutateAsync } = useChangeProjectMemberRole(SLUG, KEY);
  return () => mutateAsync({ ...ids, userId: USER_ID, data: { role: 'ADMIN' } });
}

function useRemove() {
  const { mutateAsync } = useRemoveProjectMember(SLUG, KEY);
  return () => mutateAsync({ ...ids, userId: USER_ID });
}

function useLeave() {
  const { mutateAsync } = useLeaveProject(SLUG, KEY);
  return () => mutateAsync(ids);
}

const MUTATIONS: [string, () => () => Promise<unknown>][] = [
  ['add', useAdd],
  ['role change', useRole],
  ['remove', useRemove],
  ['leave', useLeave],
];

afterEach(() => {
  routerReplaceMock.mockReset();
  sessionStore.setState({ accessToken: undefined });
  window.history.replaceState(null, '', '/');
});

describe('project member mutations cache invalidation', () => {
  beforeEach(() => {
    server.use(
      http.post('*/api/workspaces/:slug/projects/:key/members', () => HttpResponse.json({})),
      http.post('*/api/workspaces/:slug/projects/:key/leave', () => HttpResponse.json({})),
      http.patch('*/api/workspaces/:slug/projects/:key/members/:userId/role', () =>
        HttpResponse.json({}),
      ),
      http.delete(
        '*/api/workspaces/:slug/projects/:key/members/:userId',
        () => new HttpResponse(null, { status: 204 }),
      ),
    );
  });

  it('add success invalidates the six keys and leaves other workspaces alone', async () => {
    const { queryClient, wrapper } = setupClient();
    const { result } = renderHook(() => useAddProjectMember(SLUG, KEY), { wrapper });
    await result.current.mutateAsync({ slug: SLUG, key: KEY, data: { userId: USER_ID } });
    expectInvalidated(queryClient);
  });

  it('role change success invalidates the six keys and leaves other workspaces alone', async () => {
    const { queryClient, wrapper } = setupClient();
    const { result } = renderHook(() => useChangeProjectMemberRole(SLUG, KEY), { wrapper });
    await result.current.mutateAsync({
      slug: SLUG,
      key: KEY,
      userId: USER_ID,
      data: { role: 'ADMIN' },
    });
    expectInvalidated(queryClient);
  });

  it('remove success invalidates the six keys and leaves other workspaces alone', async () => {
    const { queryClient, wrapper } = setupClient();
    const { result } = renderHook(() => useRemoveProjectMember(SLUG, KEY), { wrapper });
    await result.current.mutateAsync({ slug: SLUG, key: KEY, userId: USER_ID });
    expectInvalidated(queryClient);
  });

  it('leave success invalidates the six keys and leaves other workspaces alone', async () => {
    window.history.replaceState(null, '', `/workspaces/${SLUG}/projects/${KEY}/members`);
    const { queryClient, wrapper } = setupClient();
    const { result } = renderHook(() => useLeaveProject(SLUG, KEY), { wrapper });
    await result.current.mutateAsync({ slug: SLUG, key: KEY });
    expectInvalidated(queryClient);
  });

  it.each(MUTATIONS)('%s invalidates after a lost answer', async (_name, useSend) => {
    server.use(http.all('*/api/workspaces/:slug/projects/:key/*', () => HttpResponse.error()));
    const { queryClient, wrapper } = setupClient();
    const { result } = renderHook(useSend, { wrapper });

    await expect(result.current()).rejects.toThrow();
    await waitFor(() => {
      expectInvalidated(queryClient);
    });
  });
});

describe('project membership session safety and leave navigation', () => {
  it.each(MUTATIONS)('%s touches nothing after the session changed', async (_name, useSend) => {
    startTestSession();
    window.history.replaceState(null, '', `/workspaces/${SLUG}/projects/${KEY}/members`);
    const held = holdAnswer(() => HttpResponse.json({}));
    server.use(http.all('*/api/workspaces/:slug/projects/:key/*', held.handler));
    const { queryClient, wrapper } = setupClient();
    const { result } = renderHook(useSend, { wrapper });

    const pending = result.current();
    await held.asked;
    sessionStore.setState({ accessToken: undefined });
    held.answer();
    await pending;

    for (const queryKey of keysOf(SLUG, KEY)) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
    }
    expect(routerReplaceMock).not.toHaveBeenCalled();
  });

  it('replaces to the workspace after leave only while on the project members page', async () => {
    server.use(
      http.post(
        '*/api/workspaces/:slug/projects/:key/leave',
        () => new HttpResponse(null, { status: 204 }),
      ),
    );
    window.history.replaceState(null, '', `/workspaces/${SLUG}/projects/${KEY}/members/`);
    const first = setupClient();
    const firstHook = renderHook(() => useLeaveProject(SLUG, KEY), { wrapper: first.wrapper });
    await firstHook.result.current.mutateAsync({ slug: SLUG, key: KEY });
    await waitFor(() => {
      expect(routerReplaceMock).toHaveBeenCalledWith(`/workspaces/${SLUG}`);
    });

    routerReplaceMock.mockClear();
    window.history.replaceState(null, '', `/workspaces/${SLUG}/projects/${KEY}`);
    const second = setupClient();
    const secondHook = renderHook(() => useLeaveProject(SLUG, KEY), {
      wrapper: second.wrapper,
    });
    await secondHook.result.current.mutateAsync({ slug: SLUG, key: KEY });
    expect(routerReplaceMock).not.toHaveBeenCalled();
  });

  it('treats a 404 leave as already left with the same pathname and session guards', async () => {
    server.use(
      http.post('*/api/workspaces/:slug/projects/:key/leave', () =>
        HttpResponse.json(
          {
            statusCode: 404,
            code: 'project.member_not_found',
            message: 'No longer a project member',
          },
          { status: 404 },
        ),
      ),
    );
    window.history.replaceState(null, '', `/workspaces/${SLUG}/projects/${KEY}/members`);
    const onLeft = vi.fn();
    const { wrapper } = setupClient();
    const onPage = renderHook(() => useLeaveProject(SLUG, KEY, { onLeft }), { wrapper });
    onPage.result.current.mutate({ slug: SLUG, key: KEY });
    await waitFor(() => {
      expect(routerReplaceMock).toHaveBeenCalledWith(`/workspaces/${SLUG}`);
    });
    expect(onLeft).toHaveBeenCalledTimes(1);

    routerReplaceMock.mockClear();
    window.history.replaceState(null, '', `/workspaces/${SLUG}/projects/${KEY}`);
    const away = renderHook(() => useLeaveProject(SLUG, KEY), { wrapper });
    away.result.current.mutate({ slug: SLUG, key: KEY });
    await waitFor(() => {
      expect(away.result.current.isError).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(routerReplaceMock).not.toHaveBeenCalled();
  });

  it('does not complete a late 404 leave from an ended session', async () => {
    startTestSession();
    window.history.replaceState(null, '', `/workspaces/${SLUG}/projects/${KEY}/members`);
    const held = holdAnswer(() =>
      HttpResponse.json({ statusCode: 404, code: 'project.member_not_found' }, { status: 404 }),
    );
    server.use(http.post('*/api/workspaces/:slug/projects/:key/leave', held.handler));
    const onLeft = vi.fn();
    const { wrapper } = setupClient();
    const { result } = renderHook(() => useLeaveProject(SLUG, KEY, { onLeft }), { wrapper });
    const pending = result.current.mutateAsync({ slug: SLUG, key: KEY }).catch(() => undefined);
    await held.asked;
    sessionStore.setState({ accessToken: undefined });
    held.answer();
    await pending;

    expect(onLeft).not.toHaveBeenCalled();
    expect(routerReplaceMock).not.toHaveBeenCalled();
  });
});
