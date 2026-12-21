import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskResponse } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { ApiError, createQueryClient, sessionStore, signIn } from '@/shared/api';
import { taskAssigneeField } from '../model/assignee-field';
import {
  type TaskFieldConfig,
  taskDueAtField,
  taskPriorityField,
  taskStatusField,
  taskTitleField,
} from '../model/task-fields';
import { clearPendingTaskEdits } from './pending-task-edits';
import { taskKeys, useTask } from './tasks';
import { useTaskFieldMutation } from './use-task-field-mutation';

const SLUG = 'field-mutation';
const KEY = 'WEB';
const URL = `/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-7`;
const detailKey = taskKeys.detail(SLUG, KEY, 'WEB-7');

const task: TaskResponse = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  key: 'WEB-7',
  number: 7,
  title: 'Ship it',
  description: '',
  status: 'TODO',
  column: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea1', name: 'To do', category: 'TODO' },
  author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' },
  assignee: null,
  version: 4,
  createdAt: '2026-11-30T14:05:00.000Z',
  priority: 'MEDIUM',
  dueAt: null,
  sourceMessage: null,
};

const DUE = '2099-12-20T15:00:00.000Z';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup() {
  const queryClient = createQueryClient({ retry: false });
  queryClient.setQueryData(detailKey, task);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const options = { workspaceSlug: SLUG, projectKey: KEY, taskKey: 'WEB-7' };
  return { queryClient, wrapper, options };
}

const cached = (queryClient: ReturnType<typeof setup>['queryClient']) =>
  queryClient.getQueryData<TaskResponse>(detailKey);

describe('useTaskFieldMutation with two fields of one card', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('keeps a pending deadline on the card when the priority answers first', async () => {
    const deadlineHeld = deferred();
    server.use(
      http.patch(URL, async ({ request }) => {
        const patch = (await request.json()) as Record<string, unknown>;
        if ('dueAt' in patch) {
          await deadlineHeld.promise;
          return HttpResponse.json({ ...task, priority: 'HIGH', dueAt: DUE, version: 6 });
        }
        // The priority answer still carries the old deadline: the other save is not in yet.
        return HttpResponse.json({ ...task, priority: 'HIGH', version: 5 });
      }),
    );
    const { queryClient, wrapper, options } = setup();
    const { result } = renderHook(
      () => ({
        priority: useTaskFieldMutation({ ...options, field: taskPriorityField }),
        due: useTaskFieldMutation({ ...options, field: taskDueAtField }),
      }),
      { wrapper },
    );

    act(() => {
      result.current.due.save(DUE, { version: 4, value: null });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.dueAt).toBe(DUE);
    });
    act(() => {
      result.current.priority.save('HIGH', { version: 4, value: 'MEDIUM' });
    });
    await waitFor(() => {
      expect(result.current.priority.state.status).toBe('idle');
    });
    expect(cached(queryClient)).toMatchObject({ priority: 'HIGH', dueAt: DUE, version: 5 });

    deadlineHeld.resolve();
    await waitFor(() => {
      expect(cached(queryClient)).toMatchObject({ dueAt: DUE, version: 6 });
    });
  });

  it('keeps a pending deadline after an unchanged read of the card before the saves', async () => {
    const deadlineHeld = deferred();
    server.use(
      http.get(URL, () => HttpResponse.json(task)),
      http.patch(URL, async ({ request }) => {
        const patch = (await request.json()) as Record<string, unknown>;
        if ('dueAt' in patch) {
          await deadlineHeld.promise;
          return HttpResponse.json({ ...task, priority: 'HIGH', dueAt: DUE, version: 6 });
        }
        return HttpResponse.json({ ...task, priority: 'HIGH', version: 5 });
      }),
    );
    const { queryClient, wrapper, options } = setup();
    // The card reads the task in another component than the one that saves.
    renderHook(() => useTask(SLUG, KEY, 'WEB-7'), { wrapper });
    const { result } = renderHook(
      () => ({
        priority: useTaskFieldMutation({ ...options, field: taskPriorityField }),
        due: useTaskFieldMutation({ ...options, field: taskDueAtField }),
      }),
      { wrapper },
    );
    // A read with no save running (window focus, a reconnect) that changes nothing on the card:
    // the saving component does not re-render, so it keeps what it had before it.
    await act(() => queryClient.refetchQueries({ queryKey: detailKey }));

    act(() => {
      result.current.due.save(DUE, { version: 4, value: null });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.dueAt).toBe(DUE);
    });
    act(() => {
      result.current.priority.save('HIGH', { version: 4, value: 'MEDIUM' });
    });
    await waitFor(() => {
      expect(result.current.priority.state.status).toBe('idle');
    });
    expect(cached(queryClient)).toMatchObject({ priority: 'HIGH', dueAt: DUE, version: 5 });

    deadlineHeld.resolve();
    await waitFor(() => {
      expect(cached(queryClient)).toMatchObject({ dueAt: DUE, version: 6 });
    });
  });

  it('does not put an older conflict value over a newer server task', async () => {
    const conflictHeld = deferred();
    server.use(
      http.patch(URL, async ({ request }) => {
        const patch = (await request.json()) as Record<string, unknown>;
        if ('priority' in patch) {
          await conflictHeld.promise;
          return HttpResponse.json(
            {
              statusCode: 409,
              code: 'task.version_conflict',
              message: 'The task has been changed by someone else',
              error: 'Conflict',
              task: { ...task, priority: 'LOW', version: 5 },
            },
            { status: 409 },
          );
        }
        return HttpResponse.json({ ...task, priority: 'HIGH', dueAt: DUE, version: 7 });
      }),
    );
    const { queryClient, wrapper, options } = setup();
    const { result } = renderHook(
      () => ({
        priority: useTaskFieldMutation({ ...options, field: taskPriorityField }),
        due: useTaskFieldMutation({ ...options, field: taskDueAtField }),
      }),
      { wrapper },
    );

    act(() => {
      result.current.priority.save('HIGH', { version: 4, value: 'MEDIUM' });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.priority).toBe('HIGH');
    });
    act(() => {
      result.current.due.save(DUE, { version: 4, value: null });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.version).toBe(7);
    });

    conflictHeld.resolve();
    await waitFor(() => {
      expect(result.current.priority.state.status).toBe('conflict');
    });
    // Version 7 stays and never shows the LOW of the version-5 conflict; it is marked for a
    // new read (the card's observer refetches it; this test has none, so nothing is fetched).
    await waitFor(() => {
      expect(queryClient.getQueryState(detailKey)?.isInvalidated).toBe(true);
    });
    expect(cached(queryClient)).toMatchObject({ priority: 'HIGH', version: 7 });
  });
});

describe('useTaskFieldMutation rollback', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('rolls back with the field config of the save, not one a re-render passed later', async () => {
    const failHeld = deferred();
    server.use(
      // The rollback refetch fails too, so only the rollback itself can restore the card.
      http.get(URL, () => HttpResponse.json({ message: 'down' }, { status: 503 })),
      http.patch(URL, async () => {
        await failHeld.promise;
        return HttpResponse.json({ message: 'down' }, { status: 503 });
      }),
    );
    const { queryClient, wrapper, options } = setup();
    // A config that only knows some values, like the status select built from loaded columns.
    const knowing = (known: readonly string[]): TaskFieldConfig<'priority'> => ({
      ...taskPriorityField,
      apply: (current, priority) =>
        known.includes(priority) ? taskPriorityField.apply(current, priority) : current,
    });
    const { result, rerender } = renderHook(
      ({ known }: { known: readonly string[] }) =>
        useTaskFieldMutation({ ...options, field: knowing(known) }),
      { wrapper, initialProps: { known: ['MEDIUM', 'HIGH'] } },
    );

    act(() => {
      result.current.save('HIGH', { version: 4, value: 'MEDIUM' });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.priority).toBe('HIGH');
    });
    rerender({ known: ['HIGH'] });

    failHeld.resolve();
    await waitFor(() => {
      expect(result.current.state.status).toBe('error');
    });
    expect(cached(queryClient)?.priority).toBe('MEDIUM');
  });
});

describe('useTaskFieldMutation rollback after a read during the save (UL-817)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('rolls back to the newest server value, not to the one before the save', async () => {
    const failHeld = deferred();
    let served: TaskResponse | undefined = task;
    server.use(
      // The read during the save gets somebody else's title; the read after the failure fails.
      http.get(URL, () =>
        served
          ? HttpResponse.json(served)
          : HttpResponse.json({ message: 'down' }, { status: 503 }),
      ),
      http.patch(URL, async () => {
        await failHeld.promise;
        return HttpResponse.json({ message: 'down' }, { status: 503 });
      }),
    );
    const { queryClient, wrapper, options } = setup();
    renderHook(() => useTask(SLUG, KEY, 'WEB-7'), { wrapper });
    const { result } = renderHook(
      () => useTaskFieldMutation({ ...options, field: taskTitleField }),
      { wrapper },
    );

    act(() => {
      result.current.save('Mine', { version: 4, value: 'Ship it' });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.title).toBe('Mine');
    });
    served = { ...task, title: 'Theirs', version: 5 };
    await act(() => queryClient.refetchQueries({ queryKey: detailKey }));
    // The read keeps our pending title over theirs while the save is in flight.
    expect(cached(queryClient)).toMatchObject({ title: 'Mine', version: 5 });
    served = undefined;

    failHeld.resolve();
    await waitFor(() => {
      expect(result.current.state.status).toBe('error');
    });
    await waitFor(() => {
      expect(queryClient.getQueryState(detailKey)?.fetchStatus).toBe('idle');
    });
    expect(cached(queryClient)).toMatchObject({ title: 'Theirs', version: 5 });
  });
});

const titleSaved = () => HttpResponse.json({ ...task, title: 'Mine', version: 5 });
const titleConflict = () =>
  HttpResponse.json(
    {
      statusCode: 409,
      code: 'task.version_conflict',
      message: 'The task has been changed by someone else',
      error: 'Conflict',
      task: { ...task, title: 'Between', version: 5 },
    },
    { status: 409 },
  );
const down = () => HttpResponse.json({ message: 'down' }, { status: 503 });

describe('useTaskFieldMutation answered after a read of a newer task (UL-817)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it.each([
    ['success', 'fails', 'idle', titleSaved],
    ['success', 'works', 'idle', titleSaved],
    ['conflict', 'fails', 'conflict', titleConflict],
    ['conflict', 'works', 'conflict', titleConflict],
  ] as const)(
    'after a %s shows the newer server value and keeps the rest of the card when the re-read %s',
    async (_case, reread, status, answer) => {
      const answerHeld = deferred();
      let reads = 0;
      let served: TaskResponse | undefined = task;
      server.use(
        http.get(URL, () => {
          reads += 1;
          return served ? HttpResponse.json(served) : down();
        }),
        http.patch(URL, async ({ request }) => {
          const patch = (await request.json()) as Record<string, unknown>;
          if ('dueAt' in patch) return new Promise<never>(() => undefined);
          await answerHeld.promise;
          return answer();
        }),
      );
      const { queryClient, wrapper, options } = setup();
      const card = renderHook(() => useTask(SLUG, KEY, 'WEB-7'), { wrapper });
      const { result } = renderHook(
        () => ({
          title: useTaskFieldMutation({ ...options, field: taskTitleField }),
          due: useTaskFieldMutation({ ...options, field: taskDueAtField }),
        }),
        { wrapper },
      );
      act(() => {
        result.current.title.save('Mine', { version: 4, value: 'Ship it' });
        result.current.due.save(DUE, { version: 4, value: null });
      });
      await waitFor(() => {
        expect(cached(queryClient)).toMatchObject({ title: 'Mine', dueAt: DUE });
      });
      const theirs = { ...task, title: 'Theirs', version: 6 };
      served = theirs;
      await act(() => queryClient.refetchQueries({ queryKey: detailKey }));
      expect(cached(queryClient)).toMatchObject({ title: 'Mine', dueAt: DUE, version: 6 });
      // A checklist item is saved meanwhile: it is on the card, at the same version.
      const checklist = [
        {
          id: '0198e99f-5b4d-7b3f-b58f-0e675c876ed1',
          text: 'Write tests',
          done: false,
          position: 'a0',
        },
      ];
      act(() => {
        queryClient.setQueryData<TaskResponse>(detailKey, (old) => old && { ...old, checklist });
      });
      const checklists: unknown[] = [];
      const stop = queryClient.getQueryCache().subscribe(() => {
        checklists.push(cached(queryClient)?.checklist);
      });
      served = reread === 'works' ? { ...theirs, checklist } : undefined;
      reads = 0;

      answerHeld.resolve();
      await waitFor(() => {
        expect(result.current.title.state.status).toBe(status);
      });
      await waitFor(() => {
        expect(reads).toBe(1);
        expect(queryClient.getQueryState(detailKey)?.fetchStatus).toBe('idle');
        // The card itself, once it has rendered the outcome of the re-read.
        expect(card.result.current).toMatchObject({
          isError: reread === 'fails',
          data: { title: 'Theirs', dueAt: DUE, checklist, version: 6 },
        });
      });
      stop();

      expect(checklists.filter((seen) => seen === undefined)).toEqual([]);
    },
  );
});

describe('useTaskFieldMutation and what reached the card after the newer read (UL-817)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('does not take the field from a server task older than the card', async () => {
    const answerHeld = deferred();
    let served: TaskResponse | undefined = task;
    server.use(
      http.get(URL, () => (served ? HttpResponse.json(served) : down())),
      http.patch(URL, async () => {
        await answerHeld.promise;
        return titleSaved();
      }),
    );
    const { queryClient, wrapper, options } = setup();
    renderHook(() => useTask(SLUG, KEY, 'WEB-7'), { wrapper });
    const { result } = renderHook(
      () => useTaskFieldMutation({ ...options, field: taskTitleField }),
      { wrapper },
    );
    act(() => {
      result.current.save('Mine', { version: 4, value: 'Ship it' });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.title).toBe('Mine');
    });
    served = { ...task, title: 'Theirs', version: 6 };
    await act(() => queryClient.refetchQueries({ queryKey: detailKey }));
    expect(cached(queryClient)).toMatchObject({ title: 'Mine', version: 6 });
    served = undefined;
    // While the answer cancels the reads, the answer of another field brings version 7.
    const cancel = queryClient.cancelQueries.bind(queryClient);
    vi.spyOn(queryClient, 'cancelQueries').mockImplementationOnce(async (filters) => {
      await cancel(filters);
      queryClient.setQueryData(detailKey, { ...task, title: 'Newest', version: 7 });
    });

    answerHeld.resolve();
    await waitFor(() => {
      expect(result.current.state.status).toBe('idle');
    });

    expect(cached(queryClient)).toMatchObject({ title: 'Newest', version: 7 });
  });

  it.each([
    ['success', 'Second', titleSaved],
    ['conflict', 'Mine', titleConflict],
    ['failure', 'Mine', down],
  ] as const)(
    'keeps a second edit of the field, made in a reopened card, on a late %s of the first',
    async (_case, second, answer) => {
      const answerHeld = deferred();
      let patches = 0;
      let served: TaskResponse | undefined = task;
      server.use(
        http.get(URL, () => (served ? HttpResponse.json(served) : down())),
        http.patch(URL, async () => {
          patches += 1;
          if (patches > 1) return new Promise<never>(() => undefined);
          await answerHeld.promise;
          return answer();
        }),
      );
      const { queryClient, wrapper, options } = setup();
      renderHook(() => useTask(SLUG, KEY, 'WEB-7'), { wrapper });
      const open = () =>
        renderHook(() => useTaskFieldMutation({ ...options, field: taskTitleField }), { wrapper });
      const first = open();
      act(() => {
        first.result.current.save('Mine', { version: 4, value: 'Ship it' });
      });
      await waitFor(() => {
        expect(patches).toBe(1);
      });
      first.unmount();
      served = { ...task, title: 'Theirs', version: 6 };
      await act(() => queryClient.refetchQueries({ queryKey: detailKey }));

      const reopened = open();
      act(() => {
        reopened.result.current.save(second, { version: 6, value: 'Mine' });
      });
      await waitFor(() => {
        expect(patches).toBe(2);
      });
      expect(cached(queryClient)).toMatchObject({ title: second, version: 6 });
      const titles = new Set<string | undefined>();
      const stop = queryClient.getQueryCache().subscribe(() => {
        titles.add(cached(queryClient)?.title);
      });
      served = undefined;

      answerHeld.resolve();
      await waitFor(() => {
        expect(queryClient.isMutating()).toBe(1);
      });
      stop();

      expect([...titles]).toEqual([second]);
    },
  );
});

describe('useTaskFieldMutation with two failed edits of one field (UL-817)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it.each([
    ['no read', undefined, 'Ship it'],
    ['a read of a newer task', { ...task, title: 'Theirs', version: 6 }, 'Theirs'],
  ] as const)(
    'rolls back to the server value, not to the first unsaved edit, with %s between them',
    async (_case, between, expected) => {
      const held = [deferred(), deferred()] as const;
      let patches = 0;
      let served: TaskResponse | undefined = task;
      server.use(
        http.get(URL, () => (served ? HttpResponse.json(served) : down())),
        http.patch(URL, async () => {
          const answer = held[patches === 0 ? 0 : 1];
          patches += 1;
          await answer.promise;
          return down();
        }),
      );
      const { queryClient, wrapper, options } = setup();
      const card = renderHook(() => useTask(SLUG, KEY, 'WEB-7'), { wrapper });
      const open = () =>
        renderHook(() => useTaskFieldMutation({ ...options, field: taskTitleField }), { wrapper });
      const first = open();
      act(() => {
        first.result.current.save('Mine', { version: 4, value: 'Ship it' });
      });
      await waitFor(() => {
        expect(patches).toBe(1);
      });
      first.unmount();
      if (between) {
        served = between;
        await act(() => queryClient.refetchQueries({ queryKey: detailKey }));
      }
      const reopened = open();
      act(() => {
        reopened.result.current.save('Second', { version: between?.version ?? 4, value: 'Mine' });
      });
      await waitFor(() => {
        expect(patches).toBe(2);
      });
      // Every read from here on fails, so only the rollback can restore the card.
      served = undefined;

      held[0].resolve();
      await waitFor(() => {
        expect(queryClient.isMutating()).toBe(1);
      });
      expect(cached(queryClient)?.title).toBe('Second');
      held[1].resolve();
      await waitFor(() => {
        expect(reopened.result.current.state.status).toBe('error');
      });

      await waitFor(() => {
        expect(card.result.current).toMatchObject({ isError: true, data: { title: expected } });
      });
    },
  );
});

describe('useTaskFieldMutation answered after a refused read (UL-817)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it.each([
    ['success', 'idle', titleSaved],
    ['conflict', 'conflict', titleConflict],
    ['failure', 'error', down],
  ] as const)('does not bring the card back on a %s', async (_case, status, answer) => {
    const answerHeld = deferred();
    let reads = 0;
    let refused = false;
    server.use(
      http.get(URL, () => {
        reads += 1;
        return refused
          ? HttpResponse.json({ message: 'Not found' }, { status: 404 })
          : HttpResponse.json(task);
      }),
      http.patch(URL, async () => {
        await answerHeld.promise;
        return answer();
      }),
    );
    const { queryClient, wrapper, options } = setup();
    const card = renderHook(() => useTask(SLUG, KEY, 'WEB-7'), { wrapper });
    const { result } = renderHook(
      () => useTaskFieldMutation({ ...options, field: taskTitleField }),
      { wrapper },
    );
    act(() => {
      result.current.save('Mine', { version: 4, value: 'Ship it' });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.title).toBe('Mine');
    });
    refused = true;
    await act(() => queryClient.refetchQueries({ queryKey: detailKey }));
    await waitFor(() => {
      expect(cached(queryClient)).toBeUndefined();
    });
    const shown: unknown[] = [];
    const stop = queryClient.getQueryCache().subscribe(() => {
      shown.push(cached(queryClient));
    });
    reads = 0;

    answerHeld.resolve();
    await waitFor(() => {
      expect(result.current.state.status).toBe(status);
    });
    // Whether the user may see the task again is asked from the server.
    await waitFor(() => {
      expect(reads).toBe(1);
      expect(card.result.current.isError).toBe(true);
    });
    stop();

    expect(shown.filter((seen) => seen !== undefined)).toEqual([]);
  });

  it.each([
    ['success', 'idle', titleSaved],
    ['conflict', 'conflict', titleConflict],
    ['failure', 'error', down],
  ] as const)(
    'keeps the refusal on a %s that comes before the card dropped its task',
    async (_case, status, answer) => {
      const answerHeld = deferred();
      server.use(
        http.patch(URL, async () => {
          await answerHeld.promise;
          return answer();
        }),
      );
      const { queryClient, wrapper, options } = setup();
      const { result } = renderHook(
        () => useTaskFieldMutation({ ...options, field: taskTitleField }),
        { wrapper },
      );
      act(() => {
        result.current.save('Mine', { version: 4, value: 'Ship it' });
      });
      await waitFor(() => {
        expect(cached(queryClient)?.title).toBe('Mine');
      });
      // The state right after a refused read: no observer here, so nothing drops the task.
      const refusal = new ApiError(404, { message: 'Not found' });
      queryClient
        .getQueryCache()
        .find({ queryKey: detailKey })
        ?.setState({ status: 'error', error: refusal });

      answerHeld.resolve();
      await waitFor(() => {
        expect(result.current.state.status).toBe(status);
      });

      expect(queryClient.getQueryState(detailKey)).toMatchObject({
        status: 'error',
        error: refusal,
      });
    },
  );
});

describe('useTaskFieldMutation rollback of a whole field (UL-817)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('restores a column the save config does not know from the newest server task', async () => {
    const failHeld = deferred();
    const doing = {
      id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea3',
      name: 'Doing',
      category: 'IN_PROGRESS' as const,
    };
    // Created by somebody else during the save: the config of the save never heard of it.
    const review = {
      id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea4',
      name: 'Review',
      category: 'IN_PROGRESS' as const,
    };
    let served: TaskResponse | undefined = task;
    server.use(
      http.get(URL, () =>
        served
          ? HttpResponse.json(served)
          : HttpResponse.json({ message: 'down' }, { status: 503 }),
      ),
      http.patch(URL, async () => {
        await failHeld.promise;
        return HttpResponse.json({ message: 'down' }, { status: 503 });
      }),
    );
    const { queryClient, wrapper, options } = setup();
    renderHook(() => useTask(SLUG, KEY, 'WEB-7'), { wrapper });
    const { result } = renderHook(
      () => useTaskFieldMutation({ ...options, field: taskStatusField([task.column, doing]) }),
      { wrapper },
    );

    act(() => {
      result.current.save(doing.id, { version: 4, value: task.column.id });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.column).toEqual(doing);
    });
    served = { ...task, status: 'IN_PROGRESS', column: review, version: 5 };
    await act(() => queryClient.refetchQueries({ queryKey: detailKey }));
    served = undefined;

    failHeld.resolve();
    await waitFor(() => {
      expect(result.current.state.status).toBe('error');
    });
    await waitFor(() => {
      expect(queryClient.getQueryState(detailKey)?.fetchStatus).toBe('idle');
    });
    expect(cached(queryClient)).toMatchObject({ column: review, version: 5 });
  });
});

describe('useTaskFieldMutation rollback of the assignee (UL-817)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('restores the whole person the server sent, not only the id', async () => {
    const failHeld = deferred();
    const ann = { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec5', name: 'Ann' };
    // Assigned by somebody else during the save: the picker of the save does not offer him.
    const bob = { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec6', name: 'Bob' };
    let served: TaskResponse | undefined = task;
    server.use(
      http.get(URL, () =>
        served
          ? HttpResponse.json(served)
          : HttpResponse.json({ message: 'down' }, { status: 503 }),
      ),
      http.patch(URL, async () => {
        await failHeld.promise;
        return HttpResponse.json({ message: 'down' }, { status: 503 });
      }),
    );
    const { queryClient, wrapper, options } = setup();
    renderHook(() => useTask(SLUG, KEY, 'WEB-7'), { wrapper });
    const { result } = renderHook(
      () => useTaskFieldMutation({ ...options, field: taskAssigneeField([ann]) }),
      { wrapper },
    );

    act(() => {
      result.current.save(ann.id, { version: 4, value: null });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.assignee).toEqual(ann);
    });
    served = { ...task, assignee: bob, version: 5 };
    await act(() => queryClient.refetchQueries({ queryKey: detailKey }));
    served = undefined;

    failHeld.resolve();
    await waitFor(() => {
      expect(result.current.state.status).toBe('error');
    });
    await waitFor(() => {
      expect(queryClient.getQueryState(detailKey)?.fetchStatus).toBe('idle');
    });
    expect(cached(queryClient)).toMatchObject({ assignee: bob, version: 5 });
  });
});

describe('useTaskFieldMutation and "My work" (UL-310)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  const doneColumn = {
    id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea2',
    name: 'Done',
    category: 'DONE' as const,
  };

  const colleague = { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3', name: 'Bob' };

  it.each([
    ['set to Done', taskStatusField([doneColumn]), doneColumn.id],
    ['reassigned', taskAssigneeField([colleague]), colleague.id],
  ] as const)('marks the list stale once a task is %s', async (_case, config, value) => {
    // Both fields carry an id; the hook is generic over one of them.
    const field = config as TaskFieldConfig<'columnId'>;
    server.use(http.patch(URL, () => HttpResponse.json({ ...task, version: 5 })));
    const { queryClient, wrapper, options } = setup();
    const mine = taskKeys.mine(SLUG);
    queryClient.setQueryData(mine, []);
    const { result } = renderHook(() => useTaskFieldMutation({ ...options, field }), { wrapper });

    act(() => {
      result.current.save(value, { version: 4, value: field.read(task) });
    });
    await waitFor(() => {
      expect(queryClient.getQueryState(mine)?.isInvalidated).toBe(true);
    });
  });
});

describe('useTaskFieldMutation and a cleared cache (UL-817)', () => {
  it('does not put a save that never settled over the reads after a sign-out', async () => {
    sessionStore.setState({ accessToken: undefined });
    server.use(
      http.get(URL, () => HttpResponse.json(task)),
      // Never answers: the save stays in flight if it ever leaves.
      http.patch(URL, () => new Promise<never>(() => undefined)),
    );
    const { queryClient, wrapper, options } = setup();
    const save = renderHook(() => useTaskFieldMutation({ ...options, field: taskPriorityField }), {
      wrapper,
    });
    onlineManager.setOnline(false);
    try {
      act(() => {
        save.result.current.save('HIGH', { version: 4, value: 'MEDIUM' });
      });
      await waitFor(() => {
        expect(cached(queryClient)?.priority).toBe('HIGH');
      });
      // Signing out clears the client; the paused save goes with it and never settles.
      queryClient.clear();
    } finally {
      onlineManager.setOnline(true);
    }
    save.unmount();

    const card = renderHook(() => useTask(SLUG, KEY, 'WEB-7'), { wrapper });

    await waitFor(() => {
      expect(card.result.current.data).toMatchObject({ priority: 'MEDIUM', version: 4 });
    });
  });

  it('drops the unsent edits of a session at its end, while the next one saves something', async () => {
    sessionStore.setState({ accessToken: undefined });
    const otherUrl = `/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-8`;
    server.use(
      http.get(URL, () => HttpResponse.json(task)),
      // Never answer: the first account's save stays paused, the next account's stays in flight.
      http.patch(URL, () => new Promise<never>(() => undefined)),
      http.patch(otherUrl, () => new Promise<never>(() => undefined)),
    );
    const { queryClient, wrapper, options } = setup();
    const save = renderHook(() => useTaskFieldMutation({ ...options, field: taskTitleField }), {
      wrapper,
    });
    onlineManager.setOnline(false);
    try {
      act(() => {
        save.result.current.save('Unsent draft', { version: 4, value: 'Ship it' });
      });
      await waitFor(() => {
        expect(cached(queryClient)?.title).toBe('Unsent draft');
      });
      // The session ends: what SessionGate and the sign-out item do.
      clearPendingTaskEdits(queryClient);
      queryClient.clear();
    } finally {
      onlineManager.setOnline(true);
    }
    save.unmount();

    // The next account saves another task; its save is still running when it opens the card.
    const other = renderHook(
      () => useTaskFieldMutation({ ...options, taskKey: 'WEB-8', field: taskPriorityField }),
      { wrapper },
    );
    act(() => {
      other.result.current.save('HIGH', { version: 1, value: 'MEDIUM' });
    });
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(1);
    });
    const card = renderHook(() => useTask(SLUG, KEY, 'WEB-7'), { wrapper });

    await waitFor(() => {
      expect(card.result.current.data).toMatchObject({ title: 'Ship it', version: 4 });
    });
  });
});

describe('useTaskFieldMutation and the session (UL-817)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('drops the unsent edits of an account when another signs in without a sign-out', async () => {
    server.use(
      http.get(URL, () => HttpResponse.json(task)),
      http.post('/api/auth/login', () => HttpResponse.json({ accessToken: 'second-account' })),
      // Never answers: the first account's save is still in flight while the second reads.
      http.patch(URL, () => new Promise<never>(() => undefined)),
    );
    const { queryClient, wrapper, options } = setup();
    const save = renderHook(() => useTaskFieldMutation({ ...options, field: taskTitleField }), {
      wrapper,
    });
    act(() => {
      save.result.current.save('Unsent draft', { version: 4, value: 'Ship it' });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.title).toBe('Unsent draft');
    });

    // Another account signs in here. The pending edits must not hang on the removal of the
    // queries that finishes a sign-in: the card is read again with the cache as it is.
    await act(async () => {
      await signIn({ email: 'bob@example.com', password: 'correct horse' });
    });
    expect(queryClient.isMutating()).toBe(1);
    const card = renderHook(() => useTask(SLUG, KEY, 'WEB-7'), { wrapper });
    await act(() => queryClient.refetchQueries({ queryKey: detailKey }));

    await waitFor(() => {
      expect(card.result.current.data).toMatchObject({ title: 'Ship it', version: 4 });
    });
    expect(cached(queryClient)?.title).toBe('Ship it');
  });

  it('writes nothing of a save that answers after the sign-out', async () => {
    const answerHeld = deferred();
    server.use(
      http.patch(URL, async () => {
        await answerHeld.promise;
        return HttpResponse.json({ ...task, title: 'Mine', version: 5 });
      }),
    );
    const { queryClient, wrapper, options } = setup();
    const { result } = renderHook(
      () => useTaskFieldMutation({ ...options, field: taskTitleField }),
      { wrapper },
    );
    act(() => {
      result.current.save('Mine', { version: 4, value: 'Ship it' });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.title).toBe('Mine');
    });

    // What the sign-out does.
    clearPendingTaskEdits(queryClient);
    queryClient.clear();
    answerHeld.resolve();
    await waitFor(() => {
      expect(result.current.state.status).toBe('idle');
    });

    expect(cached(queryClient)).toBeUndefined();
  });

  it('writes no conflict task of a save that answers 409 after the sign-out', async () => {
    const answerHeld = deferred();
    server.use(
      http.patch(URL, async () => {
        await answerHeld.promise;
        return HttpResponse.json(
          {
            statusCode: 409,
            code: 'task.version_conflict',
            message: 'The task has been changed by someone else',
            error: 'Conflict',
            task: { ...task, title: 'Somebody else', version: 6 },
          },
          { status: 409 },
        );
      }),
    );
    const { queryClient, wrapper, options } = setup();
    const { result } = renderHook(
      () => useTaskFieldMutation({ ...options, field: taskTitleField }),
      { wrapper },
    );
    act(() => {
      result.current.save('Mine', { version: 4, value: 'Ship it' });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.title).toBe('Mine');
    });

    clearPendingTaskEdits(queryClient);
    queryClient.clear();
    answerHeld.resolve();
    await waitFor(() => {
      expect(result.current.state.status).toBe('conflict');
    });

    expect(cached(queryClient)).toBeUndefined();
  });

  it('leaves the next account card alone when a save of the previous one fails', async () => {
    const failHeld = deferred();
    let served: TaskResponse = task;
    server.use(
      http.get(URL, () => HttpResponse.json(served)),
      http.post('/api/auth/login', () => HttpResponse.json({ accessToken: 'second-account' })),
      http.patch(URL, async () => {
        await failHeld.promise;
        return HttpResponse.json({ message: 'down' }, { status: 503 });
      }),
    );
    const { queryClient, wrapper, options } = setup();
    const { result } = renderHook(
      () => useTaskFieldMutation({ ...options, field: taskTitleField }),
      { wrapper },
    );
    act(() => {
      result.current.save('Mine', { version: 4, value: 'Ship it' });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.title).toBe('Mine');
    });

    // Another account signs in and reads the card, with the title the first account was saving.
    await act(async () => {
      await signIn({ email: 'bob@example.com', password: 'correct horse' });
    });
    served = { ...task, title: 'Mine', version: 5 };
    const card = renderHook(() => useTask(SLUG, KEY, 'WEB-7'), { wrapper });
    await act(() => queryClient.refetchQueries({ queryKey: detailKey }));
    await waitFor(() => {
      expect(card.result.current.data).toMatchObject({ title: 'Mine', version: 5 });
    });
    // No observer left to read the card again, so a write or an invalidation would stay visible.
    card.unmount();

    failHeld.resolve();
    await waitFor(() => {
      expect(result.current.state.status).toBe('error');
    });

    // Neither rolled back to what the first account saw nor marked for a new read.
    expect(cached(queryClient)).toMatchObject({ title: 'Mine', version: 5 });
    expect(queryClient.getQueryState(detailKey)?.isInvalidated).toBe(false);
  });

  it('puts nothing on the card for a save whose session ended before it began', async () => {
    server.use(http.patch(URL, () => new Promise<never>(() => undefined)));
    const { queryClient, wrapper, options } = setup();
    const { result } = renderHook(
      () => useTaskFieldMutation({ ...options, field: taskTitleField }),
      { wrapper },
    );

    act(() => {
      result.current.save('Mine', { version: 4, value: 'Ship it' });
      // The session ends right after the click, before the save reaches its optimistic write.
      clearPendingTaskEdits(queryClient);
    });
    await waitFor(() => {
      expect(result.current.state.status).toBe('saving');
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));

    expect(cached(queryClient)?.title).toBe('Ship it');
  });
});
