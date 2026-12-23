import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import type { TaskResponse } from '@app/contracts';
import { taskKeys, useTask } from '@/entities/task';
import { server } from '@/shared/api-mocks-node';
import { createQueryClient, sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { TaskTextField } from './task-text-field';

const SLUG = 'edit-field';
const KEY = 'WEB';
const URL = `/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12`;

const baseTask: TaskResponse = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  key: 'WEB-12',
  number: 12,
  title: 'Старое название',
  description: 'Старое описание',
  status: 'TODO',
  column: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea1', name: 'To do', category: 'TODO' },
  author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Анна' },
  assignee: null,
  version: 3,
  createdAt: '2026-11-30T14:05:00.000Z',
  priority: 'MEDIUM',
  dueAt: null,
  blockedReason: null,
  sourceMessage: null,
};

/** The card as the page renders it: both fields read the one detail query. */
function Card() {
  const task = useTask(SLUG, KEY, 'WEB-12');
  if (!task.data) return null;
  return (
    <>
      <TaskTextField field="title" task={task.data} workspaceSlug={SLUG} projectKey={KEY}>
        <h1>{task.data.title}</h1>
      </TaskTextField>
      <TaskTextField field="description" task={task.data} workspaceSlug={SLUG} projectKey={KEY}>
        <p data-testid="description">{task.data.description}</p>
      </TaskTextField>
    </>
  );
}

/** The server's stored task; GET answers it, PATCH handlers read and replace it. */
let stored: TaskResponse;
let patches: unknown[];

function conflict(task: TaskResponse) {
  return HttpResponse.json(
    {
      statusCode: 409,
      code: 'task.version_conflict',
      message: 'The task has been changed by someone else',
      error: 'Conflict',
      task,
    },
    { status: 409 },
  );
}

/** A PATCH that behaves like the api: version check, then apply and increment. */
function realPatch() {
  return http.patch(URL, async ({ request }) => {
    const body = (await request.json()) as {
      version: number;
      title?: string;
      description?: string;
    };
    patches.push(body);
    if (body.version !== stored.version) return conflict(stored);
    stored = {
      ...stored,
      title: body.title ?? stored.title,
      description: body.description ?? stored.description,
      version: stored.version + 1,
    };
    return HttpResponse.json(stored);
  });
}

/** The card loaded at `stored`; later changes of `stored` are someone else's edits. */
function renderCard() {
  const queryClient = createQueryClient({ retry: false });
  queryClient.setQueryData(taskKeys.detail(SLUG, KEY, 'WEB-12'), stored);
  return renderWithApi(<Card />, { locale: 'ru', queryClient });
}

async function editTitle(text: string) {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Изменить название' }));
  const input = screen.getByRole('textbox', { name: 'Название задачи' });
  await user.clear(input);
  await user.type(input, `${text}{Enter}`);
  return user;
}

describe('TaskTextField', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
    stored = baseTask;
    patches = [];
    server.use(http.get(URL, () => HttpResponse.json(stored)));
  });

  it('saves a new title with the version it was opened at', async () => {
    server.use(realPatch());
    renderCard();

    await editTitle('Новое название');

    expect(await screen.findByRole('heading', { name: 'Новое название' })).toBeInTheDocument();
    await waitFor(() => {
      expect(patches).toEqual([{ version: 3, title: 'Новое название' }]);
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the title being saved on the card when the task is read again meanwhile', async () => {
    const answer = Promise.withResolvers<undefined>();
    server.use(
      http.patch(URL, async () => {
        await answer.promise;
        stored = { ...stored, title: 'Новое название', version: stored.version + 1 };
        return HttpResponse.json(stored);
      }),
    );
    const { queryClient } = renderCard();
    await editTitle('Новое название');

    // Somebody else changed the priority: `task:updated` makes the open card read the task, and
    // the answer still has the old title.
    stored = { ...stored, priority: 'HIGH', version: 4 };
    const detailKey = taskKeys.detail(SLUG, KEY, 'WEB-12');
    await act(() => queryClient.invalidateQueries({ queryKey: detailKey }));

    expect(queryClient.getQueryData(detailKey)).toMatchObject({
      title: 'Новое название',
      priority: 'HIGH',
      version: 4,
    });
    expect(screen.getByRole('heading', { name: 'Новое название' })).toBeInTheDocument();

    answer.resolve(undefined);
    await waitFor(() => {
      expect(queryClient.getQueryData(detailKey)).toMatchObject({ version: 5 });
    });
    expect(screen.getByRole('heading', { name: 'Новое название' })).toBeInTheDocument();
  });

  it('shows a newer edit by someone else once the slower answer of the save comes', async () => {
    const answer = Promise.withResolvers<undefined>();
    server.use(
      http.patch(URL, async () => {
        await answer.promise;
        return HttpResponse.json({ ...baseTask, title: 'Моё', version: 4 });
      }),
    );
    const { queryClient } = renderCard();
    await editTitle('Моё');

    // Our save committed v4, then somebody renamed the task again (v5) and `task:updated` made
    // the card read it before our answer arrived.
    stored = { ...baseTask, title: 'Их', version: 5 };
    const detailKey = taskKeys.detail(SLUG, KEY, 'WEB-12');
    await act(() => queryClient.invalidateQueries({ queryKey: detailKey }));
    answer.resolve(undefined);

    expect(await screen.findByRole('heading', { name: 'Их' })).toBeInTheDocument();
    expect(queryClient.getQueryData(detailKey)).toMatchObject({ title: 'Их', version: 5 });
  });

  it('keeps the text being typed when the task is read again meanwhile', async () => {
    const { queryClient } = renderCard();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Изменить описание' }));
    const input = screen.getByRole('textbox', { name: 'Описание задачи' });
    await user.type(input, ' и черновик');

    stored = { ...stored, priority: 'HIGH', version: 4 };
    await act(() =>
      queryClient.invalidateQueries({ queryKey: taskKeys.detail(SLUG, KEY, 'WEB-12') }),
    );

    expect(input).toHaveValue('Старое описание и черновик');
    expect(input).toHaveFocus();
  });

  it('trims the title and sends nothing when it did not change', async () => {
    server.use(realPatch());
    renderCard();

    await editTitle('  Старое название  ');

    expect(screen.getByRole('heading', { name: 'Старое название' })).toBeInTheDocument();
    expect(patches).toEqual([]);
  });

  it('does not save an empty title', async () => {
    server.use(realPatch());
    renderCard();

    await editTitle('   ');

    expect(screen.getByText('Введите название задачи')).toBeInTheDocument();
    expect(patches).toEqual([]);
  });

  it('cancels with Escape and keeps the stored title', async () => {
    renderCard();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Изменить название' }));
    await user.type(screen.getByRole('textbox', { name: 'Название задачи' }), 'xyz{Escape}');

    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Старое название' })).toBeInTheDocument();
  });

  it('on 5xx shows the stored title, keeps the typed one and saves it on «Повторить»', async () => {
    let fail = true;
    server.use(
      http.patch(URL, async ({ request }) => {
        const body = (await request.json()) as { version: number; title: string };
        patches.push(body);
        if (fail) {
          return HttpResponse.json(
            { statusCode: 500, code: 'server.internal', message: 'Internal server error' },
            { status: 500 },
          );
        }
        stored = { ...stored, title: body.title, version: stored.version + 1 };
        return HttpResponse.json(stored);
      }),
    );
    renderCard();

    const user = await editTitle('Новое название');

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Не удалось сохранить название')).toBeInTheDocument();
    expect(within(alert).getByText(/Ваш вариант: «Новое название»/)).toBeInTheDocument();
    // The field rolled back to the actual state.
    expect(screen.getByRole('heading', { name: 'Старое название' })).toBeInTheDocument();

    fail = false;
    await user.click(within(alert).getByRole('button', { name: 'Повторить' }));

    expect(await screen.findByRole('heading', { name: 'Новое название' })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
    // The repeat is the same request: same base version, so a change made meanwhile would
    // still surface as a conflict.
    await waitFor(() => {
      expect(patches).toEqual([
        { version: 3, title: 'Новое название' },
        { version: 3, title: 'Новое название' },
      ]);
    });
  });

  it('rolls back to what the card showed before the save, not to the opened value', async () => {
    server.use(http.patch(URL, () => HttpResponse.error()));
    const { queryClient } = renderCard();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Изменить название' }));
    // A refetch lands while the user types: someone renamed the task meanwhile.
    stored = { ...baseTask, title: 'Их название', version: 4 };
    queryClient.setQueryData(taskKeys.detail(SLUG, KEY, 'WEB-12'), stored);
    const input = screen.getByRole('textbox', { name: 'Название задачи' });
    await user.clear(input);
    await user.type(input, 'Моё название{Enter}');

    await screen.findByRole('alert');
    // Rolled back right away, before the re-read answers (it fails too while offline).
    expect(screen.getByRole('heading', { name: 'Их название' })).toBeInTheDocument();
  });

  it('on a network failure offers «Повторить» with the network text', async () => {
    server.use(http.patch(URL, () => HttpResponse.error()));
    renderCard();

    await editTitle('Новое название');

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(/Проверьте подключение к сети/)).toBeInTheDocument();
    expect(within(alert).getByRole('button', { name: 'Повторить' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Старое название' })).toBeInTheDocument();
  });

  it('offers no retry on 403 and shows the api text', async () => {
    server.use(
      http.patch(URL, () =>
        HttpResponse.json(
          {
            statusCode: 403,
            code: 'task.write_forbidden',
            message: 'Forbidden',
            error: 'Forbidden',
          },
          { status: 403 },
        ),
      ),
    );
    renderCard();

    await editTitle('Новое название');

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(/не можете создавать и редактировать/)).toBeInTheDocument();
    expect(within(alert).queryByRole('button', { name: 'Повторить' })).not.toBeInTheDocument();
    await userEvent.setup().click(within(alert).getByRole('button', { name: 'Закрыть' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('on 409 shows the current title, keeps the typed one and saves it over on «Повторить»', async () => {
    // Someone renamed the task after the card was loaded.
    const theirs = { ...baseTask, title: 'Их название', version: 4 };
    server.use(realPatch());
    renderCard();
    stored = theirs;

    const user = await editTitle('Моё название');

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Задачу успели изменить')).toBeInTheDocument();
    expect(within(alert).getByText(/Ваш вариант: «Моё название»/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Их название' })).toBeInTheDocument();

    await user.click(within(alert).getByRole('button', { name: 'Повторить' }));

    expect(await screen.findByRole('heading', { name: 'Моё название' })).toBeInTheDocument();
    await waitFor(() => {
      expect(patches).toEqual([
        { version: 3, title: 'Моё название' },
        { version: 4, title: 'Моё название' },
      ]);
    });
  });

  it('on «Повторить» saves over the title on screen, not over a newer one only in the cache', async () => {
    stored = { ...baseTask, title: 'Их название', version: 4 };
    server.use(realPatch());
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(taskKeys.detail(SLUG, KEY, 'WEB-12'), baseTask);
    // The field keeps the task it was last rendered with, as before a render that is still due.
    const field = (task: TaskResponse) => (
      <TaskTextField field="title" task={task} workspaceSlug={SLUG} projectKey={KEY}>
        <h1>{task.title}</h1>
      </TaskTextField>
    );
    const { rerender } = renderWithApi(field(baseTask), { locale: 'ru', queryClient });
    const user = await editTitle('Моё название');
    await screen.findByRole('alert');
    rerender(field(stored));

    stored = { ...stored, title: 'Ещё новее', version: 5 };
    act(() => {
      queryClient.setQueryData(taskKeys.detail(SLUG, KEY, 'WEB-12'), stored);
    });
    await user.click(screen.getByRole('button', { name: 'Повторить' }));

    await waitFor(() => {
      expect(patches).toHaveLength(2);
    });
    expect(patches[1]).toEqual({ version: 4, title: 'Моё название' });
    expect(await screen.findByText('Задачу успели изменить')).toBeInTheDocument();
    expect(stored.title).toBe('Ещё новее');
  });

  it('reopens the editor on the kept text after a conflict', async () => {
    server.use(realPatch());
    renderCard();
    stored = { ...baseTask, title: 'Их название', version: 4 };

    const user = await editTitle('Моё название');
    await screen.findByRole('alert');

    await user.click(screen.getByRole('button', { name: 'Изменить название' }));

    const input = screen.getByRole('textbox', { name: 'Название задачи' });
    expect(input).toHaveValue('Моё название');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Cancelling the editor does not lose the kept text: the banner comes back with it.
    await user.type(input, '{Escape}');
    expect(await screen.findByText(/Ваш вариант: «Моё название»/)).toBeInTheDocument();
  });

  it('merges a 409 caused only by another field and re-sends at the newer version', async () => {
    server.use(realPatch());
    renderCard();
    // Someone changed only the description meanwhile.
    stored = { ...baseTask, description: 'Их описание', version: 4 };

    await editTitle('Новое название');

    expect(await screen.findByRole('heading', { name: 'Новое название' })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId('description')).toHaveTextContent('Их описание');
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(patches).toEqual([
        { version: 3, title: 'Новое название' },
        { version: 4, title: 'Новое название' },
      ]);
    });
  });

  it('treats a 409 that already holds the typed value as saved', async () => {
    server.use(realPatch());
    renderCard();
    stored = { ...baseTask, title: 'Новое название', version: 4 };

    await editTitle('Новое название');

    await waitFor(() => {
      expect(patches).toHaveLength(1);
    });
    expect(screen.getByRole('heading', { name: 'Новое название' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('edits the description with Ctrl+Enter, keeping line breaks', async () => {
    server.use(realPatch());
    renderCard();
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Изменить описание' }));
    const textarea = screen.getByRole('textbox', { name: 'Описание задачи' });
    await user.clear(textarea);
    await user.type(textarea, 'Строка 1{Enter}Строка 2{Control>}{Enter}{/Control}');

    await waitFor(() => {
      expect(patches).toEqual([{ version: 3, description: 'Строка 1\nСтрока 2' }]);
    });
    expect(screen.getByTestId('description')).toHaveTextContent('Строка 1 Строка 2');
  });

  it('saves the title and then the description of one card without a conflict', async () => {
    server.use(realPatch());
    renderCard();

    const user = await editTitle('Новое название');
    await screen.findByRole('heading', { name: 'Новое название' });
    await user.click(screen.getByRole('button', { name: 'Изменить описание' }));
    const textarea = screen.getByRole('textbox', { name: 'Описание задачи' });
    await user.clear(textarea);
    await user.type(textarea, 'Новое описание{Control>}{Enter}{/Control}');

    await waitFor(() => {
      expect(patches).toEqual([
        { version: 3, title: 'Новое название' },
        { version: 4, description: 'Новое описание' },
      ]);
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
