import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskResponse } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { goOffline, holdCancelQueries } from '@/shared/lib/testing';
import {
  ApiError,
  createQueryClient,
  ensureSessionHandlers,
  sessionStore,
  signIn,
} from '@/shared/api';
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
  blockedReason: null,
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
    let stored = task;
    server.use(
      http.get(URL, () => HttpResponse.json(stored)),
      http.patch(URL, async ({ request }) => {
        const patch = (await request.json()) as Record<string, unknown>;
        if ('dueAt' in patch) {
          await deadlineHeld.promise;
          stored = { ...task, priority: 'HIGH', dueAt: DUE, version: 6 };
        } else {
          stored = { ...task, priority: 'HIGH', version: 5 };
        }
        return HttpResponse.json(stored);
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

describe('the source message in the answer to a save (UL-884)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  const ID = '0198e99f-5b4d-7b3f-b58f-0e675c876ed1';
  const named = {
    sourceMessage: {
      messageId: ID,
      channelId: ID,
      authorName: 'Ann',
      preview: 'text',
      deleted: false,
      channelReadable: true,
    },
    thread: { readable: true as const, rootId: ID, channelId: ID },
  };
  const hidden = {
    sourceMessage: {
      messageId: null,
      channelId: null,
      authorName: null,
      preview: null,
      deleted: false,
      channelReadable: false,
    },
    thread: { readable: false as const },
  };
  const conflict = (current: object) =>
    HttpResponse.json(
      {
        statusCode: 409,
        code: 'task.version_conflict',
        message: 'Changed',
        error: 'Conflict',
        task: current,
      },
      { status: 409 },
    );

  /** Saves a title over a card that shows `shown`; `meanwhile` runs before the answer. */
  async function save(shown: object, answer: () => Response, meanwhile?: object) {
    const held = deferred();
    server.use(
      http.patch(URL, async () => {
        await held.promise;
        return answer();
      }),
    );
    const { queryClient, wrapper, options } = setup();
    queryClient.setQueryData(detailKey, { ...task, ...shown });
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
    if (meanwhile) {
      queryClient.setQueryData<TaskResponse>(
        detailKey,
        (card) => card && { ...card, ...meanwhile },
      );
    }
    held.resolve();
    await waitFor(() => {
      expect(cached(queryClient)?.version).toBe(5);
    });
    return { queryClient, result };
  }

  it.each([
    ['success', () => HttpResponse.json({ ...task, ...named, title: 'Mine', version: 5 })],
    ['conflict', () => conflict({ ...task, ...named, title: 'Theirs', version: 5 })],
  ])('is not brought back by a %s after its channel was lost', async (_case, answer) => {
    const { queryClient } = await save(named, answer, hidden);
    expect(cached(queryClient)).toMatchObject(hidden);
  });

  it('goes when the answer is the first to tell of the loss', async () => {
    const { queryClient } = await save(named, () =>
      HttpResponse.json({ ...task, ...hidden, title: 'Mine', version: 5 }),
    );
    expect(cached(queryClient)).toMatchObject(hidden);
  });

  it('may still have its ids in a conflict of an older server, and never on the card', async () => {
    const older = { ...named.sourceMessage, authorName: null, preview: null, deleted: true };
    const { queryClient, result } = await save(hidden, () =>
      conflict({
        ...task,
        ...hidden,
        sourceMessage: { ...older, channelReadable: false },
        title: 'Theirs',
        version: 5,
      }),
    );
    await waitFor(() => {
      expect(result.current.state).toEqual({ status: 'conflict', value: 'Mine' });
    });
    expect(cached(queryClient)).toMatchObject({ ...hidden, title: 'Theirs' });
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
const titleConflictWith = (title: string) =>
  HttpResponse.json(
    {
      statusCode: 409,
      code: 'task.version_conflict',
      message: 'The task has been changed by someone else',
      error: 'Conflict',
      task: { ...task, title, version: 5 },
    },
    { status: 409 },
  );
const titleConflict = () => titleConflictWith('Between');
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
});

describe('useTaskFieldMutation in a card opened again during a save (UL-817)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  /** A card closed while its title is being saved, and opened again by `open`. */
  async function closedDuringSave(answer: () => Response) {
    const answerHeld = deferred();
    const patches: unknown[] = [];
    const api: { served: TaskResponse } = { served: task };
    server.use(
      http.get(URL, () => HttpResponse.json(api.served)),
      http.patch(URL, async ({ request }) => {
        patches.push(await request.json());
        if (patches.length > 1) return new Promise<never>(() => undefined);
        await answerHeld.promise;
        return answer();
      }),
    );
    const { queryClient, wrapper, options } = setup();
    const open = () =>
      renderHook(
        () => ({
          title: useTaskFieldMutation({ ...options, field: taskTitleField }),
          priority: useTaskFieldMutation({ ...options, field: taskPriorityField }),
        }),
        { wrapper },
      );
    const first = open();
    act(() => {
      first.result.current.title.save('Mine', { version: 4, value: 'Ship it' });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.title).toBe('Mine');
    });
    first.unmount();
    return { queryClient, wrapper, open, api, patches, answerHeld };
  }

  it.each([
    ['success', 'idle', titleSaved],
    ['conflict', 'conflict', titleConflict],
    ['failure', 'error', down],
  ] as const)(
    'saves the field again only after the first save, a %s, let the newer value be seen',
    async (_case, status, answer) => {
      const card = await closedDuringSave(answer);
      renderHook(() => useTask(SLUG, KEY, 'WEB-7'), { wrapper: card.wrapper });
      card.api.served = { ...task, title: 'Theirs', version: 6 };
      await act(() => card.queryClient.refetchQueries({ queryKey: detailKey }));

      const { result } = card.open();
      expect(result.current.title.state).toEqual({ status: 'saving', value: 'Mine' });
      expect(result.current.priority.state.status).toBe('idle');
      act(() => {
        result.current.title.save('Second', { version: 6, value: 'Mine' });
      });
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(cached(card.queryClient)).toMatchObject({ title: 'Mine', version: 6 });
      expect(card.patches).toEqual([{ version: 4, title: 'Mine' }]);

      card.answerHeld.resolve();
      await waitFor(() => {
        expect(result.current.title.state.status).toBe(status);
      });
      expect(cached(card.queryClient)).toMatchObject({ title: 'Theirs', version: 6 });
      act(() => {
        result.current.title.save('Second', { version: 6, value: 'Theirs' });
      });
      await waitFor(() => {
        expect(card.patches).toHaveLength(2);
      });
    },
  );

  it.each([
    ['success', 'idle', titleSaved],
    ['conflict', 'conflict', titleConflict],
    ['failure', 'error', down],
  ] as const)(
    'stays locked by a save whose card was dropped and loaded again, until its late %s',
    async (_case, status, answer) => {
      const card = await closedDuringSave(answer);
      const theirs = { ...task, title: 'Theirs', version: 6 };
      card.api.served = theirs;
      card.queryClient.removeQueries({ queryKey: detailKey });
      card.queryClient.setQueryData(detailKey, theirs);

      const { result } = card.open();
      expect(result.current.title.state).toEqual({ status: 'saving', value: 'Mine' });
      act(() => {
        result.current.title.save('Second', { version: 6, value: 'Theirs' });
      });
      // Another field is free.
      act(() => {
        result.current.priority.save('HIGH', { version: 6, value: 'MEDIUM' });
      });
      await waitFor(() => {
        expect(card.patches).toHaveLength(2);
      });
      expect(card.patches).toEqual([
        { version: 4, title: 'Mine' },
        { version: 6, priority: 'HIGH' },
      ]);
      // The loaded card shows the server's title, not the one of the save it does not know.
      expect(cached(card.queryClient)).toMatchObject({ title: 'Theirs', version: 6 });

      card.answerHeld.resolve();
      await waitFor(() => {
        expect(result.current.title.state.status).toBe(status);
      });
      expect(cached(card.queryClient)).toMatchObject({
        title: 'Theirs',
        priority: 'HIGH',
        version: 6,
      });
      act(() => {
        result.current.title.save('Second', { version: 6, value: 'Theirs' });
      });
      await waitFor(() => {
        expect(card.patches[2]).toEqual({ version: 6, title: 'Second' });
      });
    },
  );

  it.each([
    ['another task', { workspaceSlug: SLUG, projectKey: KEY, taskKey: 'WEB-8' }],
    [
      'the same key in another project',
      { workspaceSlug: SLUG, projectKey: 'APP', taskKey: 'WEB-7' },
    ],
    [
      'the same key in another workspace',
      { workspaceSlug: 'other', projectKey: KEY, taskKey: 'WEB-7' },
    ],
  ])('does not lock the same field of %s', async (_case, other) => {
    const card = await closedDuringSave(titleSaved);
    const { workspaceSlug, projectKey, taskKey } = other;
    const otherPatches: unknown[] = [];
    server.use(
      http.patch(
        `/api/workspaces/${workspaceSlug}/projects/${projectKey}/tasks/${taskKey}`,
        async ({ request }) => {
          otherPatches.push(await request.json());
          return titleSaved();
        },
      ),
    );
    const { result } = renderHook(() => useTaskFieldMutation({ ...other, field: taskTitleField }), {
      wrapper: card.wrapper,
    });
    expect(card.queryClient.isMutating()).toBe(1);
    expect(result.current.state).toEqual({ status: 'idle' });

    act(() => {
      result.current.save('Other', { version: 4, value: 'Ship it' });
    });
    await waitFor(() => {
      expect(otherPatches).toEqual([{ version: 4, title: 'Other' }]);
    });
  });

  it('is not locked by a save of an ended session', async () => {
    const card = await closedDuringSave(titleSaved);
    clearPendingTaskEdits(card.queryClient);

    expect(card.queryClient.isMutating()).toBe(1);
    expect(card.open().result.current.title.state.status).toBe('idle');
  });

  it('rolls back at once without a network and keeps the value for Retry (UL-843)', async () => {
    const network = goOffline(server);
    const patches: unknown[] = [];
    const { queryClient, wrapper, options } = setup();
    const open = () =>
      renderHook(() => useTaskFieldMutation({ ...options, field: taskTitleField }), { wrapper });
    const first = open();
    act(() => {
      first.result.current.save('Mine', { version: 4, value: 'Ship it' });
    });
    await waitFor(() => {
      expect(first.result.current.state).toMatchObject({
        status: 'error',
        value: 'Mine',
        retryable: true,
      });
    });
    expect(cached(queryClient)?.title).toBe('Ship it');
    first.unmount();

    // The card is closed and opened again, and the network is back: nothing leaves by itself.
    const { result } = open();
    expect(result.current.state).toMatchObject({ status: 'error', value: 'Mine' });
    server.use(
      http.get(URL, () => HttpResponse.json(task)),
      http.patch(URL, async ({ request }) => {
        patches.push(await request.json());
        return titleSaved();
      }),
    );
    await act(async () => {
      await network.comeBack();
    });
    expect(patches).toEqual([]);

    act(() => {
      result.current.retry(task);
    });
    await waitFor(() => {
      expect(result.current.state.status).toBe('idle');
    });
    expect(patches).toEqual([{ version: 4, title: 'Mine' }]);
  });

  it('does not take the same value set by somebody else for its own after an offline failure', async () => {
    const network = goOffline(server);
    const patches: unknown[] = [];
    const { wrapper, options } = setup();
    const { result } = renderHook(
      () => useTaskFieldMutation({ ...options, field: taskTitleField }),
      { wrapper },
    );
    act(() => {
      result.current.save('Mine', { version: 4, value: 'Ship it' });
    });
    await waitFor(() => {
      expect(result.current.state.status).toBe('error');
    });

    // Meanwhile somebody else gives the task that very title: this save never left the browser.
    server.use(
      http.get(URL, () => new Promise<never>(() => undefined)),
      http.patch(URL, async ({ request }) => {
        patches.push(await request.json());
        return titleConflictWith('Mine');
      }),
    );
    await act(async () => {
      await network.comeBack();
    });
    act(() => {
      result.current.save('Second', result.current.baseOf(task));
    });
    await waitFor(() => {
      expect(result.current.state).toEqual({ status: 'conflict', value: 'Second' });
    });
    expect(patches).toEqual([{ version: 4, title: 'Second' }]);
  });
});

describe('useTaskFieldMutation answered after a refused read (UL-817)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it.each([
    ['success', titleSaved],
    ['conflict', titleConflict],
    ['failure', down],
  ] as const)('does not bring the card back on a %s', async (_case, answer) => {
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
    // Whether the user may see the task again is asked from the server.
    await waitFor(() => {
      expect(reads).toBe(1);
      expect(card.result.current.isError).toBe(true);
    });
    stop();
    // The refusal takes the value that was not saved with it (UL-827).
    await waitFor(() => {
      expect(result.current.state.status).toBe('idle');
    });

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

describe('useTaskFieldMutation and a read its answer cancels (UL-817)', () => {
  const ITEM = {
    id: '0198e99f-5b4d-7b3f-b58f-0e675c876ed1',
    text: 'Call them',
    done: false,
    position: 'a0',
  };
  const saved: TaskResponse = { ...task, title: 'Mine', version: 5 };
  const conflicted: TaskResponse = { ...task, title: 'Theirs', version: 5 };

  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  /** A title save whose answer is `answer`, held until `release`; `state.stored` is what GET shows. */
  function heldSave(answer: () => Response, open: boolean) {
    const answerHeld = deferred();
    const state = { stored: task, reads: 0, patches: 0, holdReads: false };
    server.use(
      http.get(URL, async () => {
        state.reads += 1;
        const seen = state.stored;
        // Never answers: only a cancel ends such a read.
        if (state.holdReads) await new Promise(() => undefined);
        return HttpResponse.json(seen);
      }),
      http.patch(URL, async () => {
        state.patches += 1;
        await answerHeld.promise;
        state.holdReads = false;
        return answer();
      }),
    );
    const { queryClient, wrapper, options } = setup();
    // Fresh data: opening the card reads nothing by itself.
    queryClient.setQueryDefaults(detailKey, { staleTime: Infinity });
    if (open) renderHook(() => useTask(SLUG, KEY, 'WEB-7'), { wrapper });
    const { result } = renderHook(
      () => useTaskFieldMutation({ ...options, field: taskTitleField }),
      { wrapper },
    );
    const save = async () => {
      act(() => {
        result.current.save('Mine', { version: 4, value: 'Ship it' });
      });
      await waitFor(() => {
        expect(state.patches).toBe(1);
      });
    };
    return { queryClient, result, state, save, release: answerHeld.resolve };
  }

  const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 50)));

  it.each([
    { name: 'a success', status: 'idle', title: 'Mine', answer: () => HttpResponse.json(saved) },
    {
      name: 'a conflict',
      status: 'conflict',
      title: 'Theirs',
      answer: () =>
        HttpResponse.json(
          {
            statusCode: 409,
            code: 'task.version_conflict',
            message: 'The task has been changed by someone else',
            error: 'Conflict',
            task: conflicted,
          },
          { status: 409 },
        ),
    },
  ])(
    'shows a newer change whose read was cancelled by $name, with one more read',
    async ({ status, title, answer }) => {
      const { queryClient, result, state, save, release } = heldSave(answer, true);
      await save();
      // A colleague changed the priority after the version the answer carries.
      state.stored = { ...task, title, priority: 'HIGH', version: 6 };
      state.holdReads = true;
      act(() => {
        void queryClient.invalidateQueries({ queryKey: detailKey });
      });
      await waitFor(() => {
        expect(state.reads).toBe(1);
      });

      release();
      await waitFor(() => {
        expect(cached(queryClient)).toMatchObject({ title, priority: 'HIGH', version: 6 });
      });
      await waitFor(() => {
        expect(result.current.state.status).toBe(status);
      });
      await settle();
      expect(state.reads).toBe(2);
    },
  );

  it('brings back a checklist item added during the save that the answer lacks', async () => {
    const { queryClient, state, save, release } = heldSave(() => HttpResponse.json(saved), true);
    await save();
    act(() => {
      queryClient.setQueryData<TaskResponse>(
        detailKey,
        (current) => current && { ...current, checklist: [ITEM] },
      );
    });
    state.stored = { ...saved, checklist: [ITEM] };

    release();
    await waitFor(() => {
      expect(cached(queryClient)).toMatchObject({ version: 5, checklist: [ITEM] });
    });
    await settle();
    expect(state.reads).toBe(1);
  });

  it('only marks a closed card stale, so the next opening reads it', async () => {
    const { queryClient, state, save, release } = heldSave(() => HttpResponse.json(saved), false);
    await save();

    release();
    await waitFor(() => {
      expect(cached(queryClient)?.version).toBe(5);
    });
    await waitFor(() => {
      expect(queryClient.getQueryState(detailKey)?.isInvalidated).toBe(true);
    });
    await settle();
    expect(state.reads).toBe(0);
  });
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
      // Never answers: the save stays in flight.
      http.patch(URL, () => new Promise<never>(() => undefined)),
    );
    const { queryClient, wrapper, options } = setup();
    const save = renderHook(() => useTaskFieldMutation({ ...options, field: taskPriorityField }), {
      wrapper,
    });
    act(() => {
      save.result.current.save('HIGH', { version: 4, value: 'MEDIUM' });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.priority).toBe('HIGH');
    });
    // Signing out clears the client; the save in flight goes with it and never settles.
    queryClient.clear();
    save.unmount();

    const card = renderHook(() => useTask(SLUG, KEY, 'WEB-7'), { wrapper });

    await waitFor(() => {
      expect(card.result.current.data).toMatchObject({ priority: 'MEDIUM', version: 4 });
    });
  });

  it('drops the unanswered edits of a session at its end, while the next one saves something', async () => {
    sessionStore.setState({ accessToken: undefined });
    const otherUrl = `/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-8`;
    server.use(
      http.get(URL, () => HttpResponse.json(task)),
      // Never answer: the saves of both accounts stay in flight.
      http.patch(URL, () => new Promise<never>(() => undefined)),
      http.patch(otherUrl, () => new Promise<never>(() => undefined)),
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
    // The session ends: what SessionGate and the sign-out item do.
    clearPendingTaskEdits(queryClient);
    queryClient.clear();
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
    // The cleared cache does not know the save any more, so nothing tells that it was answered.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(result.current.state.status).toBe('idle');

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
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(result.current.state.status).toBe('idle');

    // Neither rolled back to what the first account saw nor marked for a new read.
    expect(cached(queryClient)).toMatchObject({ title: 'Mine', version: 5 });
    expect(queryClient.getQueryState(detailKey)?.isInvalidated).toBe(false);
  });

  it('neither shows nor sends a save whose session ended before it began', async () => {
    const patches: unknown[] = [];
    server.use(
      http.patch(URL, async ({ request }) => {
        patches.push(await request.json());
        return titleSaved();
      }),
    );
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
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(result.current.state.status).toBe('idle');

    expect(cached(queryClient)?.title).toBe('Ship it');
    expect(patches).toEqual([]);
  });

  /** A title save of the first account, and what its PATCH requests carried. */
  function firstAccountSave(answer: () => Response | Promise<Response>) {
    const sent: { token: string | null; body: unknown }[] = [];
    server.use(
      http.get(URL, () => HttpResponse.json(task)),
      http.post('/api/auth/login', () => HttpResponse.json({ accessToken: 'second-account' })),
      http.patch(URL, async ({ request }) => {
        sent.push({
          token: request.headers.get('Authorization'),
          body: await request.json(),
        });
        return answer();
      }),
    );
    ensureSessionHandlers();
    sessionStore.setState({ accessToken: 'first-account' });
    const { queryClient, wrapper, options } = setup();
    const { result } = renderHook(
      () => useTaskFieldMutation({ ...options, field: taskTitleField }),
      { wrapper },
    );
    const save = async () => {
      act(() => {
        result.current.save('Mine', { version: 4, value: 'Ship it' });
      });
      await waitFor(() => {
        expect(cached(queryClient)?.title).toBe('Mine');
      });
    };
    const switchAccount = () =>
      act(async () => {
        await signIn({ email: 'bob@example.com', password: 'correct horse' });
      });
    return { queryClient, result, sent, save, switchAccount };
  }

  const firstSent = { token: 'Bearer first-account', body: { version: 4, title: 'Mine' } };

  it('does not repeat a save after a 409 as the account that signed in meanwhile', async () => {
    const answerHeld = deferred();
    const { queryClient, result, sent, save, switchAccount } = firstAccountSave(async () => {
      await answerHeld.promise;
      // Only another field changed: within one session this is merged by a second PATCH.
      return HttpResponse.json(
        {
          statusCode: 409,
          code: 'task.version_conflict',
          message: 'The task has been changed by someone else',
          error: 'Conflict',
          task: { ...task, priority: 'HIGH', version: 5 },
        },
        { status: 409 },
      );
    });
    await save();
    await waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    await switchAccount();
    answerHeld.resolve();

    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(result.current.state.status).toBe('idle');
    expect(sent).toEqual([firstSent]);
  });

  it('does not send a save that waited for a cancelled read as the next account', async () => {
    const { queryClient, result, sent, switchAccount } = firstAccountSave(titleSaved);
    const held = holdCancelQueries(queryClient);
    act(() => {
      result.current.save('Mine', { version: 4, value: 'Ship it' });
    });
    await waitFor(() => {
      expect(held.cancel).toHaveBeenCalled();
    });
    await switchAccount();
    held.release();

    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(result.current.state.status).toBe('idle');
    expect(sent).toEqual([]);
  });

  it('does not send the kept value of the previous account on Retry', async () => {
    const answerHeld = deferred();
    const { result, sent, save, switchAccount } = firstAccountSave(async () => {
      await answerHeld.promise;
      return down();
    });
    await save();
    answerHeld.resolve();
    await waitFor(() => {
      expect(result.current.state.status).toBe('error');
    });
    await switchAccount();

    act(() => {
      result.current.retry(task);
    });
    await waitFor(() => {
      expect(result.current.state.status).toBe('idle');
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(sent).toEqual([firstSent]);
  });
});

describe('useTaskFieldMutation after a failure nobody saw (UL-827)', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  const DAY_MS = 24 * 60 * 60 * 1000;

  /** A card whose title and priority failed to save after it was closed. */
  async function failedWhileClosed(answer: () => Response = down) {
    const answersHeld = deferred();
    const patches: unknown[] = [];
    const api: { served: TaskResponse | undefined; answer: () => Response } = {
      served: task,
      answer,
    };
    server.use(
      http.get(URL, () =>
        api.served
          ? HttpResponse.json(api.served)
          : HttpResponse.json({ message: 'Not found' }, { status: 404 }),
      ),
      http.patch(URL, async ({ request }) => {
        patches.push(await request.json());
        await answersHeld.promise;
        return api.answer();
      }),
    );
    const { queryClient, wrapper, options } = setup();
    const open = () =>
      renderHook(
        () => ({
          task: useTask(SLUG, KEY, 'WEB-7'),
          title: useTaskFieldMutation({ ...options, field: taskTitleField }),
          priority: useTaskFieldMutation({ ...options, field: taskPriorityField }),
        }),
        { wrapper },
      );
    const first = open();
    act(() => {
      first.result.current.title.save('Mine', { version: 4, value: 'Ship it' });
      first.result.current.priority.save('HIGH', { version: 4, value: 'MEDIUM' });
    });
    await waitFor(() => {
      expect(patches).toHaveLength(2);
    });
    first.unmount();
    answersHeld.resolve();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    patches.length = 0;
    return { queryClient, wrapper, options, open, api, patches };
  }

  it('shows every failed field of the card opened again, over the server values', async () => {
    const card = await failedWhileClosed();
    const { result } = card.open();

    expect(result.current.title.state).toMatchObject({ status: 'error', value: 'Mine' });
    expect(result.current.priority.state).toMatchObject({ status: 'error', value: 'HIGH' });
    expect(cached(card.queryClient)).toMatchObject({ title: 'Ship it', priority: 'MEDIUM' });
    expect(card.patches).toEqual([]);

    // One field settled leaves the other one waiting.
    act(() => {
      result.current.title.dismiss();
    });
    await waitFor(() => {
      expect(result.current.title.state).toEqual({ status: 'idle' });
    });
    expect(result.current.priority.state.status).toBe('error');
  });

  it('keeps the value however long the card stays closed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const card = await failedWhileClosed();
      act(() => {
        vi.advanceTimersByTime(DAY_MS);
      });
      expect(card.open().result.current.title.state).toMatchObject({
        status: 'error',
        value: 'Mine',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('saves the kept value on Retry and keeps nothing of it after that', async () => {
    const card = await failedWhileClosed();
    const { result } = card.open();
    card.api.answer = titleSaved;
    act(() => {
      result.current.title.retry(task);
    });
    await waitFor(() => {
      expect(result.current.title.state).toEqual({ status: 'idle' });
    });

    expect(card.patches).toEqual([{ version: 4, title: 'Mine' }]);
    const kept = card.queryClient.getMutationCache().findAll({ mutationKey: detailKey });
    expect(kept.map(({ options }) => options.mutationKey?.at(-1))).toEqual(['priority']);
  });

  it('asks before it saves over a value somebody else set meanwhile', async () => {
    const card = await failedWhileClosed();
    card.api.served = { ...task, title: 'Theirs', version: 5 };
    card.api.answer = () =>
      HttpResponse.json(
        {
          statusCode: 409,
          code: 'task.version_conflict',
          message: 'The task has been changed by someone else',
          error: 'Conflict',
          task: card.api.served,
        },
        { status: 409 },
      );
    const { result } = card.open();
    await waitFor(() => {
      expect(result.current.task.data?.title).toBe('Theirs');
    });
    expect(result.current.title.state).toMatchObject({ status: 'error', value: 'Mine' });

    act(() => {
      result.current.title.retry({ ...task, title: 'Theirs', version: 5 });
    });
    await waitFor(() => {
      expect(result.current.title.state).toEqual({ status: 'conflict', value: 'Mine' });
    });
    expect(cached(card.queryClient)?.title).toBe('Theirs');
    expect(card.patches).toEqual([{ version: 4, title: 'Mine' }]);
  });

  it('forgets a failure whose value a read of the card shows saved', async () => {
    const card = await failedWhileClosed();
    card.api.served = { ...task, title: 'Mine', version: 5 };
    const { result } = card.open();
    await waitFor(() => {
      expect(result.current.task.data?.title).toBe('Mine');
    });

    expect(result.current.title.state).toEqual({ status: 'idle' });
    expect(result.current.priority.state.status).toBe('error');
  });

  it('forgets the values with the access to the card', async () => {
    const card = await failedWhileClosed();
    card.api.served = undefined;
    const { result } = card.open();
    await waitFor(() => {
      expect(result.current.task.isError).toBe(true);
    });

    expect(result.current.title.state).toEqual({ status: 'idle' });
    expect(card.queryClient.getMutationCache().getAll()).toEqual([]);
  });

  it('shows nothing of it to the next session, nor on the same key elsewhere', async () => {
    const card = await failedWhileClosed();
    const elsewhere = renderHook(
      () =>
        useTaskFieldMutation({ ...card.options, workspaceSlug: 'other', field: taskTitleField }),
      { wrapper: card.wrapper },
    );
    expect(elsewhere.result.current.state).toEqual({ status: 'idle' });

    clearPendingTaskEdits(card.queryClient);
    const { result } = card.open();
    expect(result.current.title.state).toEqual({ status: 'idle' });
    act(() => {
      result.current.title.retry(task);
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(card.patches).toEqual([]);
  });

  /** The server that has `title` at version 5, whatever version 4 of the card says. */
  const titleOnServer = (title: string, patches: unknown[]) => (): Response => {
    const patch = patches.at(-1) as { version: number; title: string };
    return patch.version === 4
      ? HttpResponse.json(
          {
            statusCode: 409,
            code: 'task.version_conflict',
            message: 'The task has been changed by someone else',
            error: 'Conflict',
            task: { ...task, title, version: 5 },
          },
          { status: 409 },
        )
      : HttpResponse.json({ ...task, title: patch.title, version: 6 });
  };

  it.each([
    ['the own value that landed', down, 'Mine', 'idle'],
    ['a value of somebody else', down, 'Theirs', 'conflict'],
    [
      'the same value after a refusal that saved nothing',
      () => HttpResponse.json({ message: 'Bad request' }, { status: 400 }),
      'Mine',
      'conflict',
    ],
  ] as const)(
    'edits the field again before the card is read, over %s',
    async (_case, failure, onServer, status) => {
      const card = await failedWhileClosed(failure);
      const { result } = card.open();
      const base = result.current.title.baseOf(task);
      // The editor is open while the read comes and settles the failure.
      card.api.served = { ...task, title: onServer, version: 5 };
      await waitFor(() => {
        expect(result.current.task.data?.version).toBe(5);
      });
      card.api.answer = titleOnServer(onServer, card.patches);
      act(() => {
        result.current.title.save('Second', base);
      });
      await waitFor(() => {
        expect(card.queryClient.isMutating()).toBe(0);
        expect(card.patches.length).toBeGreaterThan(0);
      });

      await waitFor(() => {
        expect(result.current.title.state.status).toBe(status);
      });
      expect(card.patches).toEqual(
        status === 'idle'
          ? [
              { version: 4, title: 'Second' },
              { version: 5, title: 'Second' },
            ]
          : [{ version: 4, title: 'Second' }],
      );
    },
  );

  it.each([
    ['the first of them', 'Mine', 'idle'],
    ['the second of them', 'Second', 'idle'],
    ['a value of somebody else', 'Theirs', 'conflict'],
  ] as const)(
    'edits the field after two saves without an answer, over %s',
    async (_case, onServer, status) => {
      const card = await failedWhileClosed();
      const { result } = card.open();
      act(() => {
        result.current.title.save('Second', result.current.title.baseOf(task));
      });
      await waitFor(() => {
        expect(result.current.title.state).toMatchObject({ status: 'error', value: 'Second' });
      });
      card.patches.length = 0;

      card.api.answer = titleOnServer(onServer, card.patches);
      act(() => {
        result.current.title.save('Third', result.current.title.baseOf(task));
      });
      await waitFor(() => {
        expect(result.current.title.state.status).toBe(status);
      });
      const first = { version: 4, title: 'Third' };
      expect(card.patches).toEqual(status === 'idle' ? [first, { ...first, version: 5 }] : [first]);
    },
  );

  it('takes no value of an ended session for its own', async () => {
    const card = await failedWhileClosed();
    const { result } = card.open();
    expect(result.current.title.baseOf(task).unconfirmed).toEqual([
      { value: 'Mine', sentVersion: 4 },
    ]);

    clearPendingTaskEdits(card.queryClient);
    expect(result.current.title.baseOf(task)).toEqual({ version: 4, value: 'Ship it' });
  });

  it('does not take a value for its own once the card showed a newer task without it', async () => {
    const card = await failedWhileClosed();
    const { result } = card.open();
    expect(result.current.title.baseOf(task).unconfirmed).toEqual([
      { value: 'Mine', sentVersion: 4 },
    ]);
    expect(result.current.title.baseOf({ ...task, version: 5 }).unconfirmed).toBeUndefined();
  });

  it('forgets a save that fails after the access to the card was lost', async () => {
    const answerHeld = deferred();
    let refused = false;
    server.use(
      http.get(URL, () =>
        refused
          ? HttpResponse.json({ message: 'Not found' }, { status: 404 })
          : HttpResponse.json(task),
      ),
      http.patch(URL, async () => {
        await answerHeld.promise;
        return down();
      }),
    );
    const { queryClient, wrapper, options } = setup();
    const { result } = renderHook(
      () => ({
        task: useTask(SLUG, KEY, 'WEB-7'),
        title: useTaskFieldMutation({ ...options, field: taskTitleField }),
      }),
      { wrapper },
    );
    act(() => {
      result.current.title.save('Mine', { version: 4, value: 'Ship it' });
    });
    await waitFor(() => {
      expect(cached(queryClient)?.title).toBe('Mine');
    });
    refused = true;
    await act(() => queryClient.refetchQueries({ queryKey: detailKey }));
    // The access is back before the save fails.
    refused = false;
    await act(() => queryClient.refetchQueries({ queryKey: detailKey }));
    expect(result.current.title.state.status).toBe('saving');

    answerHeld.resolve();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    await waitFor(() => {
      expect(result.current.title.state).toEqual({ status: 'idle' });
    });
    expect(queryClient.getMutationCache().getAll()).toEqual([]);
    expect(cached(queryClient)?.title).toBe('Ship it');
  });

  /** A 409 with `title` at `version`. */
  const conflictAt = (title: string, version: number) => () =>
    HttpResponse.json(
      {
        statusCode: 409,
        code: 'task.version_conflict',
        message: 'The task has been changed by someone else',
        error: 'Conflict',
        task: { ...task, title, version },
      },
      { status: 409 },
    );

  /** Answers the PATCHes with `answers` in turn; what is left over fails the test. */
  const inTurn =
    (...answers: (() => Response)[]) =>
    () =>
      (answers.shift() ?? (() => HttpResponse.json({ message: 'Unexpected' }, { status: 400 })))();

  it('knows its value that was lost by the repeat at a newer version', async () => {
    const card = await failedWhileClosed();
    const { result } = card.open();
    act(() => {
      result.current.title.dismiss();
    });
    // Another field changed, so the save is repeated at version 5; that answer is lost.
    const other = { ...task, version: 5 };
    card.api.served = other;
    card.api.answer = inTurn(conflictAt('Ship it', 5), down);
    act(() => {
      result.current.title.save('Second', { version: 4, value: 'Ship it' });
    });
    await waitFor(() => {
      expect(result.current.title.state).toMatchObject({ status: 'error', value: 'Second' });
      expect(result.current.task.data?.version).toBe(5);
    });
    expect(result.current.title.baseOf({ ...task, version: 6 }).unconfirmed).toBeUndefined();

    card.patches.length = 0;
    card.api.answer = inTurn(conflictAt('Second', 6), () =>
      HttpResponse.json({ ...task, title: 'Third', version: 7 }),
    );
    act(() => {
      result.current.title.save('Third', result.current.title.baseOf(other));
    });
    await waitFor(() => {
      expect(card.patches).toHaveLength(2);
      expect(result.current.title.state).toEqual({ status: 'idle' });
    });
    expect(card.patches).toEqual([
      { version: 5, title: 'Third' },
      { version: 6, title: 'Third' },
    ]);
  });

  it('knows a value lost at a newer version than the Retry after it was sent at', async () => {
    const card = await failedWhileClosed();
    const { result } = card.open();
    const other = { ...task, version: 5 };
    card.api.served = other;
    card.api.answer = inTurn(conflictAt('Ship it', 5), down, down);
    act(() => {
      result.current.title.save('Second', { version: 4, value: 'Ship it' });
    });
    await waitFor(() => {
      expect(card.patches).toHaveLength(2);
      expect(result.current.title.state.status).toBe('error');
    });
    act(() => {
      result.current.title.retry(other);
    });
    await waitFor(() => {
      expect(card.patches).toHaveLength(3);
      expect(result.current.title.state.status).toBe('error');
    });
    expect(card.patches.at(-1)).toEqual({ version: 4, title: 'Second' });

    expect(result.current.title.baseOf(other).unconfirmed).toEqual([
      { value: 'Second', sentVersion: 5 },
    ]);
  });

  it.each([
    ['the first value put back after the own one was seen', 'Mine', 'Ship it'],
    ['the lost value set after a newer task did not have it', 'Ship it', 'Mine'],
  ])('asks before it saves over %s', async (_case, seenFirst, seenNext) => {
    const card = await failedWhileClosed();
    const { result } = card.open();
    const base = result.current.title.baseOf(task);
    card.api.served = { ...task, title: seenNext, version: 6 };
    card.api.answer = inTurn(conflictAt(seenFirst, 5), conflictAt(seenNext, 6));
    act(() => {
      result.current.title.save('Second', base);
    });
    await waitFor(() => {
      expect(result.current.title.state).toEqual({ status: 'conflict', value: 'Second' });
    });
    expect(card.patches).toEqual([
      { version: 4, title: 'Second' },
      { version: 5, title: 'Second' },
    ]);
    expect(cached(card.queryClient)?.title).toBe(seenNext);
  });

  it('opens a stuck field after the time limit and reads the card again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let reads = 0;
      const patches: unknown[] = [];
      server.use(
        http.get(URL, () => {
          reads += 1;
          // The server saved the title; only its answer is lost.
          return HttpResponse.json(patches.length ? { ...task, title: 'Mine', version: 5 } : task);
        }),
        http.patch(URL, async ({ request }) => {
          patches.push(await request.json());
          return new Promise<never>(() => undefined);
        }),
      );
      const { queryClient, wrapper, options } = setup();
      const { result } = renderHook(
        () => ({
          task: useTask(SLUG, KEY, 'WEB-7'),
          title: useTaskFieldMutation({ ...options, field: taskTitleField }),
        }),
        { wrapper },
      );
      const seen: string[] = [];
      const stop = queryClient.getMutationCache().subscribe(({ mutation }) => {
        const error: unknown = mutation?.state.error;
        if (error instanceof Error) seen.push(error.name);
      });
      act(() => {
        result.current.title.save('Mine', { version: 4, value: 'Ship it' });
      });
      await waitFor(() => {
        expect(patches).toHaveLength(1);
      });
      expect(result.current.title.state.status).toBe('saving');
      reads = 0;

      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      await waitFor(() => {
        expect(result.current.title.state).toEqual({ status: 'idle' });
      });
      stop();
      expect(seen).toContain('TimeoutError');
      expect(reads).toBe(1);
      expect(cached(queryClient)).toMatchObject({ title: 'Mine', version: 5 });
      expect(patches).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
