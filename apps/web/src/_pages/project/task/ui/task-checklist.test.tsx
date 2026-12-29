import { screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { taskKeys } from '@/entities/task';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { goOffline, renderWithApi } from '@/shared/lib/testing';
import { TaskView } from './task-view';

vi.mock('next/navigation', () => ({ notFound: vi.fn() }));

const SLUG = 'task-checklist';
const KEY = 'WEB';
const TASK_PATH = `/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12`;
const CHECKLIST_PATH = `${TASK_PATH}/checklist`;

const ITEM_A = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea1',
  text: 'Написать миграцию',
  done: true,
  position: 'a0',
};
const ITEM_B = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea2',
  text: 'Добавить эндпоинты',
  done: false,
  position: 'a1',
};
const NEW_ITEM_ID = '0198e99f-5b4d-7b3f-b58f-0e675c876ea3';

const PROJECT_PATH = `/api/workspaces/${SLUG}/projects/${KEY}`;
const COLUMN = { id: '0198e99f-5b4d-7b3f-b58f-0e675c876eb1', name: 'To do', category: 'TODO' };

const taskBody = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  key: 'WEB-12',
  number: 12,
  title: 'Чеклист задачи',
  description: '',
  status: 'TODO',
  column: COLUMN,
  author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Анна' },
  assignee: null,
  version: 1,
  createdAt: '2026-11-30T14:05:00.000Z',
  priority: 'MEDIUM',
  dueAt: null,
  sourceMessage: null,
};

/** A tiny server: GET answers the current list, so a refetch after a failure shows the truth. */
function useChecklistApi(initial = [ITEM_A, ITEM_B]) {
  let items = initial.map((item) => ({ ...item }));
  server.use(
    http.get(TASK_PATH, () => HttpResponse.json({ ...taskBody, checklist: items })),
    // The other fields of the card (UL-278+) load their own lists; they stay minimal here.
    http.get(`${PROJECT_PATH}/columns`, () => HttpResponse.json([COLUMN])),
    http.get(`${PROJECT_PATH}/assignees`, () => HttpResponse.json([taskBody.author])),
    http.get(`${TASK_PATH}/events`, () => HttpResponse.json({ events: [], nextCursor: null })),
  );
  return {
    get items() {
      return items;
    },
    set items(next) {
      items = next;
    },
  };
}

const view = () => <TaskView workspaceSlug={SLUG} projectKey={KEY} taskKey="WEB-12" />;

/** The task, and a button that leaves it and comes back. */
function LeavablePage() {
  const [isOpen, setIsOpen] = useState(true);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setIsOpen((open) => !open);
        }}
      >
        Toggle
      </button>
      {isOpen ? view() : null}
    </>
  );
}

async function findChecklist() {
  return within(await screen.findByRole('region', { name: 'Чеклист' }, { timeout: 5000 }));
}

describe('TaskChecklist', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('renders the items in order with the done / total counter', async () => {
    useChecklistApi();
    renderWithApi(view(), { locale: 'ru' });

    const checklist = await findChecklist();
    const boxes = checklist.getAllByRole('checkbox');
    expect(boxes.map((box) => box.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    expect(checklist.getByText('Написать миграцию')).toBeInTheDocument();
    expect(checklist.getByText('1 / 2')).toBeInTheDocument();
    expect(checklist.getByRole('progressbar', { name: 'Выполнено 1 из 2' })).toBeInTheDocument();
  });

  it('shows an empty state without a counter', async () => {
    useChecklistApi([]);
    renderWithApi(view(), { locale: 'ru' });

    const checklist = await findChecklist();
    expect(checklist.getByText('Пунктов пока нет')).toBeInTheDocument();
    expect(checklist.queryByRole('progressbar')).not.toBeInTheDocument();
  });

  /** Handlers that change the GET's list the way the api would. */
  function useWritableChecklistApi() {
    const api = useChecklistApi();
    const add = vi.fn();
    const patch = vi.fn();
    const remove = vi.fn();
    server.use(
      http.post(CHECKLIST_PATH, async ({ request }) => {
        const body = (await request.json()) as { text: string };
        add(body);
        const item = { id: NEW_ITEM_ID, text: body.text, done: false, position: 'a2' };
        api.items = [...api.items, item];
        return HttpResponse.json(item, { status: 201 });
      }),
      http.patch(`${CHECKLIST_PATH}/:itemId`, async ({ params, request }) => {
        const body = (await request.json()) as { done: boolean };
        patch(params.itemId, body);
        const item = { ...api.items.find(({ id }) => id === params.itemId)!, ...body };
        api.items = api.items.map((row) => (row.id === item.id ? item : row));
        return HttpResponse.json(item);
      }),
      http.delete(`${CHECKLIST_PATH}/:itemId`, ({ params }) => {
        remove(params.itemId);
        api.items = api.items.filter(({ id }) => id !== params.itemId);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    return { api, add, patch, remove };
  }

  it('adds an item at the end and clears the field', async () => {
    const { add } = useWritableChecklistApi();
    const user = userEvent.setup();
    renderWithApi(view(), { locale: 'ru' });
    const checklist = await findChecklist();

    const field = checklist.getByRole('textbox', { name: 'Новый пункт чеклиста' });
    await user.click(field);
    await user.paste('  Тесты  ');
    await user.keyboard('{Enter}');
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ text: 'Тесты' }));
    await waitFor(() => {
      expect(checklist.getAllByRole('checkbox')).toHaveLength(3);
    });
    expect(checklist.getAllByRole('listitem').at(-1)).toHaveTextContent('Тесты');
    expect(checklist.getByText('1 / 3')).toBeInTheDocument();
    expect(field).toHaveValue('');
  });

  it('sends quick consecutive adds one after another, in the order they were typed', async () => {
    useChecklistApi([]);
    const order: string[] = [];
    let inFlight = 0;
    let overlapped = false;
    server.use(
      http.post(CHECKLIST_PATH, async ({ request }) => {
        const { text } = (await request.json()) as { text: string };
        inFlight += 1;
        overlapped ||= inFlight > 1;
        await new Promise((resolve) => setTimeout(resolve, 50));
        order.push(text);
        inFlight -= 1;
        const id = `0198e99f-5b4d-7b3f-b58f-0e675c876eb${String(order.length)}`;
        return HttpResponse.json(
          { id, text, done: false, position: `a${String(order.length)}` },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(), { locale: 'ru' });
    const checklist = await findChecklist();

    const field = checklist.getByRole('textbox', { name: 'Новый пункт чеклиста' });
    for (const text of ['Первый', 'Второй']) {
      await user.click(field);
      await user.paste(text);
      await user.keyboard('{Enter}');
    }
    await waitFor(() => {
      expect(order).toEqual(['Первый', 'Второй']);
    });
    expect(overlapped).toBe(false);
    await waitFor(() => {
      expect(checklist.getAllByRole('listitem').map((row) => row.textContent)).toEqual([
        'Первый',
        'Второй',
      ]);
    });
  });

  it('holds items added without a network on the card and sends them in order later (UL-843)', async () => {
    const { add } = useWritableChecklistApi();
    const user = userEvent.setup();
    renderWithApi(view(), { locale: 'ru' });
    const checklist = await findChecklist();
    const network = goOffline(server);

    const field = checklist.getByRole('textbox', { name: 'Новый пункт чеклиста' });
    for (const text of ['Первый', 'Второй']) {
      await user.click(field);
      await user.paste(text);
      await user.keyboard('{Enter}');
    }
    // Long enough for a request that is not held back to fail.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(checklist.getByText('Первый')).toBeInTheDocument();
    expect(checklist.getByText('Второй')).toBeInTheDocument();
    expect(add).not.toHaveBeenCalled();

    await network.comeBack();
    await waitFor(() => {
      expect(add.mock.calls.map(([body]) => (body as { text: string }).text)).toEqual([
        'Первый',
        'Второй',
      ]);
    });
  });

  it('marks, unmarks and deletes items', async () => {
    const { patch, remove } = useWritableChecklistApi();
    const user = userEvent.setup();
    renderWithApi(view(), { locale: 'ru' });
    const checklist = await findChecklist();

    await user.click(checklist.getAllByRole('checkbox')[1]!);
    expect(patch).toHaveBeenCalledWith(ITEM_B.id, { done: true });
    expect(await checklist.findByText('2 / 2')).toBeInTheDocument();

    await user.click(checklist.getAllByRole('checkbox')[0]!);
    expect(patch).toHaveBeenCalledWith(ITEM_A.id, { done: false });
    expect(await checklist.findByText('1 / 2')).toBeInTheDocument();

    await user.click(checklist.getByRole('button', { name: 'Удалить пункт «Добавить эндпоинты»' }));
    expect(remove).toHaveBeenCalledWith(ITEM_B.id);
    await waitFor(() => {
      expect(checklist.queryByText('Добавить эндпоинты')).not.toBeInTheDocument();
    });
  });

  it('keeps a quick unmark when the answer to the earlier mark arrives first', async () => {
    const api = useChecklistApi();
    const answered: boolean[] = [];
    server.use(
      http.patch(`${CHECKLIST_PATH}/:itemId`, async ({ params, request }) => {
        const body = (await request.json()) as { done: boolean };
        // The second answer takes long enough for the card to be seen between the two.
        await new Promise((resolve) => setTimeout(resolve, answered.length === 0 ? 20 : 300));
        const item = { ...api.items.find(({ id }) => id === params.itemId)!, ...body };
        api.items = api.items.map((row) => (row.id === item.id ? item : row));
        answered.push(body.done);
        return HttpResponse.json(item);
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(), { locale: 'ru' });
    const checklist = await findChecklist();

    await user.click(checklist.getAllByRole('checkbox')[1]!);
    await user.click(checklist.getAllByRole('checkbox')[1]!);
    await waitFor(() => {
      expect(answered).toEqual([true]);
    });
    // The answer «done» belongs to the first click; the card keeps the user's last word.
    expect(checklist.getAllByRole('checkbox')[1]).toHaveAttribute('aria-checked', 'false');
    await waitFor(() => {
      expect(answered).toEqual([true, false]);
    });
    expect(checklist.getAllByRole('checkbox')[1]).toHaveAttribute('aria-checked', 'false');
    expect(checklist.getByText('1 / 2')).toBeInTheDocument();
  });

  it('keeps a deleted item off the card when a refetch read it before the deletion', async () => {
    const api = useChecklistApi();
    let deleted = false;
    const patchStarted = Promise.withResolvers<undefined>();
    const finishPatch = Promise.withResolvers<undefined>();
    const deleteStarted = Promise.withResolvers<undefined>();
    const finishDelete = Promise.withResolvers<undefined>();
    server.use(
      // The mark is answered only after the deletion is queued behind it.
      http.patch(`${CHECKLIST_PATH}/:itemId`, async () => {
        patchStarted.resolve(undefined);
        await finishPatch.promise;
        return HttpResponse.json(
          { statusCode: 500, code: 'server.internal', message: 'boom', error: 'boom' },
          { status: 500 },
        );
      }),
      http.delete(`${CHECKLIST_PATH}/:itemId`, async ({ params }) => {
        deleteStarted.resolve(undefined);
        // The test lets the deletion finish only after the read has answered, so that read really
        // ran while the item still existed on the server.
        await finishDelete.promise;
        api.items = api.items.filter(({ id }) => id !== params.itemId);
        deleted = true;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(view(), { locale: 'ru' });
    const checklist = await findChecklist();

    await user.click(checklist.getAllByRole('checkbox')[0]!);
    await patchStarted.promise;
    await user.click(checklist.getByRole('button', { name: 'Удалить пункт «Добавить эндпоинты»' }));
    // The checklist mutations are serialised: the delete is already queued, and starts as soon as
    // this answer lets the failed mark finish.
    finishPatch.resolve(undefined);
    await deleteStarted.promise;
    await screen.findByRole('alert');
    // Somebody else's edit has the task read: before the deletion, so the row is back for a moment.
    void queryClient.invalidateQueries({ queryKey: taskKeys.detail(SLUG, KEY, 'WEB-12') });
    expect(await checklist.findByText('Добавить эндпоинты')).toBeInTheDocument();
    expect(deleted).toBe(false);
    finishDelete.resolve(undefined);
    await waitFor(() => {
      expect(deleted).toBe(true);
    });
    await waitFor(() => {
      expect(checklist.queryByText('Добавить эндпоинты')).not.toBeInTheDocument();
    });
    // Nothing brings it back once the deletion has been answered.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(checklist.queryByText('Добавить эндпоинты')).not.toBeInTheDocument();
  });

  it('rolls a failed mark back and offers «Повторить», which repeats it', async () => {
    useChecklistApi();
    let fail = true;
    const patch = vi.fn();
    server.use(
      http.patch(`${CHECKLIST_PATH}/:itemId`, async ({ request }) => {
        const body = (await request.json()) as { done: boolean };
        patch(body);
        if (fail) {
          return HttpResponse.json(
            { statusCode: 500, code: 'server.internal', message: 'boom', error: 'boom' },
            { status: 500 },
          );
        }
        return HttpResponse.json({ ...ITEM_B, ...body });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(), { locale: 'ru' });
    const checklist = await findChecklist();

    await user.click(checklist.getAllByRole('checkbox')[1]!);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Не удалось отметить «Добавить эндпоинты»');
    expect(checklist.getAllByRole('checkbox')[1]).toHaveAttribute('aria-checked', 'false');

    fail = false;
    await user.click(within(alert).getByRole('button', { name: 'Повторить' }));
    expect(patch).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  it('removes a failed add, and offers no retry for 403', async () => {
    useChecklistApi([]);
    server.use(
      http.post(CHECKLIST_PATH, () =>
        HttpResponse.json(
          {
            statusCode: 403,
            code: 'task.write_forbidden',
            message: 'Task write forbidden',
            error: 'Forbidden',
          },
          { status: 403 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(), { locale: 'ru' });
    const checklist = await findChecklist();

    await user.click(checklist.getByRole('textbox', { name: 'Новый пункт чеклиста' }));
    await user.paste('Пункт');
    await user.click(checklist.getByRole('button', { name: 'Добавить' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Не удалось добавить «Пункт»');
    expect(alert).toHaveTextContent('Вы не можете создавать и редактировать задачи этого проекта.');
    expect(within(alert).queryByRole('button', { name: 'Повторить' })).not.toBeInTheDocument();
    expect(checklist.getByText('Пунктов пока нет')).toBeInTheDocument();
  });

  describe('a read that crosses a change (UL-592)', () => {
    /** The next read takes its copy of the task now and answers when `release` is called. */
    function useHeldRead(api: ReturnType<typeof useChecklistApi>) {
      const reads = { count: 0 };
      const started = Promise.withResolvers<undefined>();
      const released = Promise.withResolvers<undefined>();
      server.use(
        http.get(TASK_PATH, async () => {
          reads.count += 1;
          const checklist = api.items;
          if (reads.count === 1) {
            started.resolve(undefined);
            await released.promise;
          }
          return HttpResponse.json({ ...taskBody, checklist });
        }),
      );
      return {
        reads,
        started: started.promise,
        release: async () => {
          released.resolve(undefined);
          await new Promise((resolve) => setTimeout(resolve, 50));
        },
      };
    }

    const shown = () =>
      screen.getAllByRole('checkbox').map((box) => {
        const text = box.closest('li')?.textContent ?? '';
        return box.getAttribute('aria-checked') === 'true' ? `${text} +` : text;
      });
    const readAgain = (queryClient: ReturnType<typeof renderWithApi>['queryClient']) =>
      queryClient.invalidateQueries({ queryKey: taskKeys.detail(SLUG, KEY, 'WEB-12') });

    it.each([
      ['an added item', 'add', ['Написать миграцию +', 'Добавить эндпоинты', 'Тесты']],
      ['a mark', 'mark', ['Написать миграцию +', 'Добавить эндпоинты +']],
      ['a deletion', 'delete', ['Написать миграцию +']],
    ])('does not undo %s, and is made again', async (_name, kind, expected) => {
      const api = useChecklistApi();
      const asked = Promise.withResolvers<undefined>();
      const mayStore = Promise.withResolvers<undefined>();
      const store = async (next: () => Response) => {
        asked.resolve(undefined);
        await mayStore.promise;
        return next();
      };
      server.use(
        http.post(CHECKLIST_PATH, () =>
          store(() => {
            const item = { id: NEW_ITEM_ID, text: 'Тесты', done: false, position: 'a2' };
            api.items = [...api.items, item];
            return HttpResponse.json(item, { status: 201 });
          }),
        ),
        http.patch(`${CHECKLIST_PATH}/:itemId`, () =>
          store(() => {
            api.items = [ITEM_A, { ...ITEM_B, done: true }];
            return HttpResponse.json(api.items[1]);
          }),
        ),
        http.delete(`${CHECKLIST_PATH}/:itemId`, () =>
          store(() => {
            api.items = [ITEM_A];
            return new HttpResponse(null, { status: 204 });
          }),
        ),
      );
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(view(), { locale: 'ru' });
      const checklist = await findChecklist();
      if (kind === 'add') {
        await user.click(checklist.getByRole('textbox', { name: 'Новый пункт чеклиста' }));
        await user.paste('Тесты');
        await user.keyboard('{Enter}');
      } else if (kind === 'mark') {
        await user.click(checklist.getAllByRole('checkbox')[1]!);
      } else {
        await user.click(
          checklist.getByRole('button', { name: 'Удалить пункт «Добавить эндпоинты»' }),
        );
      }
      await asked.promise;
      const held = useHeldRead(api);
      void readAgain(queryClient);
      await held.started;
      mayStore.resolve(undefined);
      await waitFor(() => {
        expect(held.reads.count).toBe(2);
      });
      await held.release();
      expect(shown()).toEqual(expected);
      expect(held.reads.count).toBe(2);
    });

    it('is made again when a new change stopped it', async () => {
      const api = useWritableChecklistApi();
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(view(), { locale: 'ru' });
      const checklist = await findChecklist();
      const held = useHeldRead(api.api);
      void readAgain(queryClient);
      await held.started;
      // Somebody else's item, which only that read could bring.
      api.api.items = [
        ...api.api.items,
        { id: `${NEW_ITEM_ID.slice(0, -1)}9`, text: 'Чужой', done: false, position: 'a9' },
      ];
      await user.click(checklist.getAllByRole('checkbox')[1]!);
      expect(await checklist.findByText('Чужой')).toBeInTheDocument();
      await held.release();
      expect(shown()).toEqual(['Написать миграцию +', 'Добавить эндпоинты +', 'Чужой']);
      expect(held.reads.count).toBe(2);
    });

    const FOREIGN = {
      id: `${NEW_ITEM_ID.slice(0, -1)}9`,
      text: 'Чужой',
      done: false,
      position: 'a9',
    };

    it('is made again after the next change when it failed', async () => {
      const { api } = useWritableChecklistApi();
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(view(), { locale: 'ru' });
      const checklist = await findChecklist();
      api.items = [...api.items, FOREIGN];
      server.use(http.get(TASK_PATH, () => HttpResponse.error(), { once: true }));
      await readAgain(queryClient);
      expect(checklist.queryByText('Чужой')).not.toBeInTheDocument();

      await user.click(checklist.getAllByRole('checkbox')[1]!);
      expect(await checklist.findByText('Чужой')).toBeInTheDocument();
      expect(shown()).toEqual(['Написать миграцию +', 'Добавить эндпоинты +', 'Чужой']);
    });

    it('is not forgotten when the task went stale on a closed page, with an add still waiting', async () => {
      const { api, add } = useWritableChecklistApi();
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(<LeavablePage />, { locale: 'ru' });
      const checklist = await findChecklist();
      const network = goOffline(server);
      await user.click(checklist.getByRole('textbox', { name: 'Новый пункт чеклиста' }));
      await user.paste('Тесты');
      await user.keyboard('{Enter}');
      await user.click(screen.getByRole('button', { name: 'Toggle' }));
      api.items = [...api.items, { ...FOREIGN, position: 'a1V' }];
      await readAgain(queryClient);
      await network.comeBack();
      await waitFor(() => {
        expect(add).toHaveBeenCalledOnce();
      });
      await user.click(screen.getByRole('button', { name: 'Toggle' }));
      await findChecklist();
      expect(await screen.findByText('Чужой')).toBeInTheDocument();
      expect(shown()).toEqual(['Написать миграцию +', 'Добавить эндпоинты', 'Чужой', 'Тесты']);
    });

    it('is one read after several changes, of which the first failed', async () => {
      const api = useChecklistApi();
      const reads = vi.fn();
      const sent: string[] = [];
      const readsAtRequest: number[] = [];
      const allTyped = Promise.withResolvers<undefined>();
      server.use(
        http.get(TASK_PATH, () => {
          reads();
          return HttpResponse.json({ ...taskBody, checklist: api.items });
        }),
        http.post(CHECKLIST_PATH, async ({ request }) => {
          const { text } = (await request.json()) as { text: string };
          sent.push(text);
          readsAtRequest.push(reads.mock.calls.length);
          // Answered sooner, the first change could settle before the next one is typed.
          await allTyped.promise;
          if (sent.length === 1) return HttpResponse.error();
          const number = String(sent.length);
          const id = `${NEW_ITEM_ID.slice(0, -1)}${number}`;
          const item = { id, text, done: false, position: `b${number}` };
          api.items = [...api.items, item];
          return HttpResponse.json(item, { status: 201 });
        }),
      );
      const user = userEvent.setup();
      renderWithApi(view(), { locale: 'ru' });
      const checklist = await findChecklist();
      const before = reads.mock.calls.length;
      const field = checklist.getByRole('textbox', { name: 'Новый пункт чеклиста' });
      for (const text of ['Раз', 'Два', 'Три']) {
        await user.click(field);
        await user.paste(text);
        await user.keyboard('{Enter}');
      }
      await waitFor(() => {
        expect(shown().slice(2)).toEqual(['Раз', 'Два', 'Три']);
      });
      allTyped.resolve(undefined);
      await waitFor(() => {
        expect(reads).toHaveBeenCalledTimes(before + 1);
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(sent).toEqual(['Раз', 'Два', 'Три']);
      expect(readsAtRequest).toEqual([before, before, before]);
      expect(reads).toHaveBeenCalledTimes(before + 1);
      expect(shown().slice(2)).toEqual(['Два', 'Три']);
    });
  });

  it('refuses an item longer than the limit', async () => {
    useChecklistApi([]);
    const user = userEvent.setup();
    renderWithApi(view(), { locale: 'ru' });
    const checklist = await findChecklist();

    await user.click(checklist.getByRole('textbox', { name: 'Новый пункт чеклиста' }));
    await user.paste('x'.repeat(301));
    expect(checklist.getByRole('button', { name: 'Добавить' })).toBeDisabled();
    expect(checklist.getByText('Пункт должен быть не длиннее 300 символов')).toBeInTheDocument();
  });

  describe('an add whose answer was lost (UL-592)', () => {
    type Answer = 'stored' | 'lost' | 'never came' | number;

    /**
     * Stores items by their key, as the api does. `answers` are for the requests in turn, `stored`
     * for the rest: `lost` stores the item and drops the answer, `never came` stores nothing.
     */
    function useKeyedChecklistApi(...answers: Answer[]) {
      const api = useChecklistApi([]);
      const sent: { text: string; clientRequestId: string }[] = [];
      const idByKey = new Map<string, string>();
      server.use(
        http.post(CHECKLIST_PATH, async ({ request }) => {
          const body = (await request.json()) as (typeof sent)[number];
          sent.push(body);
          const answer = answers.shift() ?? 'stored';
          if (answer === 'never came') return HttpResponse.error();
          if (typeof answer === 'number') {
            return HttpResponse.json(
              { statusCode: answer, code: 'task.checklist_full', message: 'No', error: 'No' },
              { status: answer },
            );
          }
          const number = idByKey.size + 1;
          const id =
            idByKey.get(body.clientRequestId) ??
            `0198e99f-5b4d-7b3f-b58f-0e675c876eb${String(number)}`;
          if (!idByKey.has(body.clientRequestId)) {
            idByKey.set(body.clientRequestId, id);
            const position = `a${String(number)}`;
            api.items = [...api.items, { id, text: body.text, done: false, position }];
          }
          if (answer === 'lost') return HttpResponse.error();
          return HttpResponse.json(
            api.items.find((item) => item.id === id),
            { status: 201 },
          );
        }),
      );
      return { api, sent };
    }

    async function typeItems(user: UserEvent, ...texts: string[]) {
      const field = screen.getByRole('textbox', { name: 'Новый пункт чеклиста' });
      for (const text of texts) {
        await user.click(field);
        await user.paste(text);
        await user.keyboard('{Enter}');
      }
    }

    const rows = () =>
      screen.queryAllByRole('checkbox').map((box) => box.closest('li')?.textContent);
    const retry = () => screen.getByRole('button', { name: 'Повторить' });

    it('is sent again with its key, which leaves one item', async () => {
      const { api, sent } = useKeyedChecklistApi('lost', 'lost');
      const user = userEvent.setup();
      renderWithApi(view(), { locale: 'ru' });
      await findChecklist();
      await typeItems(user, 'Пункт');

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Возможно, «Пункт» уже добавлен');
      expect(alert).toHaveTextContent('Проверьте подключение к сети');
      expect(alert).toHaveTextContent('При повторе второй такой пункт не появится.');
      // The card is read again and has the item by now.
      await waitFor(() => {
        expect(rows()).toEqual(['Пункт']);
      });

      // The answer to the second try is lost too.
      await user.click(retry());
      await waitFor(() => {
        expect(sent).toHaveLength(2);
      });
      await screen.findByRole('alert');
      await user.click(retry());
      await waitFor(() => {
        expect(sent).toHaveLength(3);
        expect(rows()).toEqual(['Пункт']);
      });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(sent[0]!.clientRequestId).toMatch(/^[0-9a-f-]{36}$/);
      expect(sent).toEqual([sent[0], sent[0], sent[0]]);
      expect(api.items).toHaveLength(1);
    });

    it('is added by the repeat when the request never came', async () => {
      const { sent } = useKeyedChecklistApi('never came');
      const user = userEvent.setup();
      renderWithApi(view(), { locale: 'ru' });
      await findChecklist();
      await typeItems(user, 'Пункт');
      await screen.findByRole('alert');
      await waitFor(() => {
        expect(rows()).toEqual([]);
      });
      await user.click(retry());
      await waitFor(() => {
        expect(rows()).toEqual(['Пункт']);
      });
      expect(sent[1]).toEqual(sent[0]);
    });

    it('takes its own place before the items that waited behind it', async () => {
      const { api, sent } = useKeyedChecklistApi('lost');
      const user = userEvent.setup();
      renderWithApi(view(), { locale: 'ru' });
      await findChecklist();
      const network = goOffline(server);
      await typeItems(user, 'Первый', 'Второй', 'Второй');
      await network.comeBack();
      await waitFor(() => {
        expect(sent.map(({ text }) => text)).toEqual(['Первый', 'Второй', 'Второй']);
      });
      // Two items typed alike are two items.
      expect(new Set(sent.map(({ clientRequestId }) => clientRequestId)).size).toBe(3);
      expect(await screen.findByRole('alert')).toHaveTextContent('«Первый»');

      await user.click(retry());
      await waitFor(() => {
        expect(sent).toHaveLength(4);
        expect(rows()).toEqual(['Первый', 'Второй', 'Второй']);
      });
      expect(sent[3]).toEqual(sent[0]);
      expect(api.items).toHaveLength(3);
    });

    it('stays in doubt when the repeat is refused, until the api says it is not there', async () => {
      const { sent } = useKeyedChecklistApi('never came', 429, 409);
      const user = userEvent.setup();
      renderWithApi(view(), { locale: 'ru' });
      await findChecklist();
      await typeItems(user, 'Пункт');
      await screen.findByRole('alert');

      await user.click(retry());
      await waitFor(() => {
        expect(sent).toHaveLength(2);
      });
      expect(await screen.findByRole('alert')).toHaveTextContent('Возможно, «Пункт» уже добавлен');

      // A full list: the api has looked for the key first.
      await user.click(retry());
      await waitFor(() => {
        expect(sent).toHaveLength(3);
      });
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Не удалось добавить «Пункт»');
      expect(alert).not.toHaveTextContent('При повторе');
      expect(sent[2]).toEqual(sent[0]);
    });

    it('is not in doubt when the first try is refused', async () => {
      useKeyedChecklistApi(429);
      const user = userEvent.setup();
      renderWithApi(view(), { locale: 'ru' });
      await findChecklist();
      await typeItems(user, 'Пункт');
      expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось добавить «Пункт»');
    });

    it('is another item when it is dismissed and typed again', async () => {
      const { api, sent } = useKeyedChecklistApi('lost');
      const user = userEvent.setup();
      renderWithApi(view(), { locale: 'ru' });
      await findChecklist();
      await typeItems(user, 'Пункт');
      await user.click(
        within(await screen.findByRole('alert')).getByRole('button', { name: 'Закрыть' }),
      );
      await typeItems(user, 'Пункт');
      await waitFor(() => {
        expect(api.items).toHaveLength(2);
      });
      expect(sent[1]!.clientRequestId).not.toBe(sent[0]!.clientRequestId);
    });

    it('goes out once when the task was left while it waited for the network', async () => {
      const { sent } = useKeyedChecklistApi();
      const user = userEvent.setup();
      renderWithApi(<LeavablePage />, { locale: 'ru' });
      await findChecklist();
      const network = goOffline(server);
      await typeItems(user, 'Первый', 'Второй');
      await user.click(screen.getByRole('button', { name: 'Toggle' }));
      await network.comeBack();
      await waitFor(() => {
        expect(sent.map(({ text }) => text)).toEqual(['Первый', 'Второй']);
      });
      await user.click(screen.getByRole('button', { name: 'Toggle' }));
      await findChecklist();
      await waitFor(() => {
        expect(rows()).toEqual(['Первый', 'Второй']);
      });
      expect(sent).toHaveLength(2);
    });
  });
});
