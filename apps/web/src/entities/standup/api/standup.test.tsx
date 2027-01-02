import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createQueryClient, getStandupGetSettingsQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
import { useStandupSettings, useUpdateStandupSettings } from './standup';

describe('useUpdateStandupSettings after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('writes nothing %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    const queryClient = createQueryClient({ retry: false });
    const held = holdAnswer(() => HttpResponse.json({ canManage: true }));
    server.use(http.put('*/api/workspaces/team/projects/WEB/standup', held.handler));
    const { result } = renderHook(() => useUpdateStandupSettings('team', 'WEB'), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    });

    const reread = vi.spyOn(queryClient, 'invalidateQueries');
    const saved = result.current.mutateAsync({});
    await held.asked;
    await leaveFromAnotherTab({ queryClient, nextUserSignsIn });
    held.answer();
    await saved;

    expect(queryClient.getQueryData(getStandupGetSettingsQueryKey('team', 'WEB'))).toBeUndefined();
    // Nor did it ask for anything in the next person's name.
    expect(reread).not.toHaveBeenCalled();
  });
});

describe('useUpdateStandupSettings next to a read', () => {
  const url = '*/api/workspaces/team/projects/WEB/standup';
  const settings = (localTime: string) => ({
    config: {
      channelId: '019a8f00-0000-7000-8000-000000000101',
      questions: [{ id: '019a8f00-0000-7000-8000-000000000201', text: 'Done?' }],
      localTime,
      days: [1],
      tz: 'UTC',
      enabled: true,
      updatedAt: '2026-12-10T00:00:00.000Z',
    },
    channels: [],
    canManage: true,
  });
  const conflict = (localTime: string) => ({
    statusCode: 409,
    code: 'standup.version_conflict',
    message: 'Changed',
    error: 'Conflict',
    settings: settings(localTime),
  });

  async function open() {
    startTestSession();
    const queryClient = createQueryClient({ retry: false });
    const reads = { count: 0 };
    const serve = (respond: () => Response | Promise<Response>) => {
      server.use(
        http.get(url, () => {
          reads.count += 1;
          return respond();
        }),
      );
    };
    serve(() => HttpResponse.json(settings('10:00')));
    const { result } = renderHook(
      () => ({
        read: useStandupSettings('team', 'WEB'),
        save: useUpdateStandupSettings('team', 'WEB'),
      }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        ),
      },
    );
    await waitFor(() => {
      expect(result.current.read.data).toBeDefined();
    });
    const save = () =>
      act(async () => {
        await result.current.save.mutateAsync({}).catch(() => undefined);
      });
    const time = () => result.current.read.data?.config?.localTime;
    const queryKey = getStandupGetSettingsQueryKey('team', 'WEB');
    return { queryClient, queryKey, reads, serve, save, time };
  }

  it('shows what was saved without reading it again', async () => {
    const { reads, save, time } = await open();
    server.use(http.put(url, () => HttpResponse.json(settings('11:00'))));
    await save();
    expect(time()).toBe('11:00');
    expect(reads.count).toBe(1);
  });

  it.each([
    ['a save', () => HttpResponse.json(settings('11:00'))],
    ['a conflict', () => HttpResponse.json(conflict('11:00'), { status: 409 })],
  ])('reads again after %s that a slow read may not have seen', async (_, answer) => {
    const { queryClient, queryKey, reads, serve, save, time } = await open();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    serve(async () => {
      await held;
      return HttpResponse.json(settings('10:00'));
    });
    void queryClient.invalidateQueries({ queryKey });
    await waitFor(() => {
      expect(reads.count).toBe(2);
    });
    serve(() => HttpResponse.json(settings('12:00')));
    server.use(http.put(url, answer));
    await save();
    release();
    await waitFor(() => {
      expect(time()).toBe('12:00');
    });
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(time()).toBe('12:00');
    expect(reads.count).toBe(3);
  });

  it.each([
    ['200', () => HttpResponse.json(settings('11:00'))],
    ['409', () => HttpResponse.json(conflict('11:00'), { status: 409 })],
  ])('a late %s does not show settings that were refused since', async (_, answer) => {
    const { queryClient, queryKey, serve, save } = await open();
    serve(() => HttpResponse.json({ code: 'project.not_found', message: 'no' }, { status: 404 }));
    await act(() => queryClient.invalidateQueries({ queryKey }));
    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey)?.status).toBe('error');
    });
    const seen: unknown[] = [];
    const stop = queryClient.getQueryCache().subscribe(() => {
      seen.push(queryClient.getQueryState(queryKey)?.status);
    });
    server.use(http.put(url, answer));
    await save();
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    stop();
    expect(seen).not.toContain('success');
    expect(queryClient.getQueryState(queryKey)?.status).toBe('error');
  });
});
