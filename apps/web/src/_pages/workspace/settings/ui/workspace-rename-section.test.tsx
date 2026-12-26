import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ensureSessionHandlers,
  getWorkspaceGetBySlugQueryKey,
  getWorkspaceListQueryKey,
  sessionStore,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { toast } from '@/shared/ui/toast';
import { WorkspaceRenameSection } from './workspace-rename-section';

vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));

const SLUG = 'rename-team';
const DETAILS_URL = `*/api/workspaces/${SLUG}`;

function postWorkspace(name = 'Старая команда'): Promise<Response> {
  return fetch('http://api.example.invalid/api/workspaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, slug: SLUG }),
  });
}

/** The workspace with a name of its own, whose rename answers when `held.answer()` is called. */
function heldRename({ answerAtOnce = false } = {}) {
  let storedName = 'Старая команда';
  const held = holdAnswer(() => HttpResponse.json({ id: 'ws-1', name: storedName, slug: SLUG }));
  if (answerAtOnce) held.answer();
  server.use(
    http.get(DETAILS_URL, () =>
      HttpResponse.json({
        id: 'ws-1',
        name: storedName,
        slug: SLUG,
        role: 'OWNER',
        canCreateProject: true,
      }),
    ),
    http.patch(DETAILS_URL, async ({ request }) => {
      storedName = ((await request.json()) as { name: string }).name;
      return held.handler();
    }),
  );
  const setStoredName = (name: string) => {
    storedName = name;
  };
  return { held, setStoredName };
}

afterEach(() => {
  sessionStore.setState({ accessToken: undefined });
  vi.mocked(toast).mockClear();
});

describe('WorkspaceRenameSection (UL-747)', () => {
  it('renames the workspace, shows the saved state and refreshes the caches', async () => {
    let storedName = 'Старая команда';
    let patched: unknown;
    await postWorkspace(storedName);
    server.use(
      http.get(DETAILS_URL, () =>
        HttpResponse.json({
          id: 'ws-1',
          name: storedName,
          slug: SLUG,
          role: 'OWNER',
          canCreateProject: true,
        }),
      ),
      http.patch(DETAILS_URL, async ({ request }) => {
        patched = await request.json();
        storedName = (patched as { name: string }).name;
        return HttpResponse.json({ id: 'ws-1', name: storedName, slug: SLUG });
      }),
    );
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<WorkspaceRenameSection workspaceSlug={SLUG} />, {
      locale: 'ru',
    });
    // The switcher had loaded the list before the settings page was opened.
    queryClient.setQueryData(getWorkspaceListQueryKey(), [
      { id: 'ws-1', name: 'Старая команда', slug: SLUG },
    ]);

    const nameInput = await screen.findByLabelText('Название');
    expect(nameInput).toHaveValue('Старая команда');
    expect(screen.getByLabelText('Адрес')).toHaveValue(SLUG);

    await user.clear(nameInput);
    await user.type(nameInput, 'Новая команда');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));

    await waitFor(() => {
      expect(toast).toHaveBeenCalledExactlyOnceWith({ palette: 'success', title: 'Сохранено' });
    });
    expect(patched).toEqual({ name: 'Новая команда' });
    await waitFor(() => {
      expect(
        queryClient.getQueryData<{ name: string }>(getWorkspaceGetBySlugQueryKey(SLUG))?.name,
      ).toBe('Новая команда');
      expect(
        queryClient.getQueryData<{ name: string }[]>(getWorkspaceListQueryKey())?.[0]?.name,
      ).toBe('Новая команда');
    });
    // The saved name is the new baseline: the button rests until the next edit.
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
  });

  it('locks the field while saving and gives the focus back afterwards', async () => {
    const { held } = heldRename();
    const user = userEvent.setup();
    renderWithApi(<WorkspaceRenameSection workspaceSlug={SLUG} />, { locale: 'ru' });

    const nameInput = await screen.findByLabelText('Название');
    await user.clear(nameInput);
    await user.type(nameInput, 'Новая команда{Enter}');
    await held.asked;
    await waitFor(() => {
      expect(nameInput).toBeDisabled();
    });
    await user.type(nameInput, ' потеряется');
    // jsdom keeps the focus on a field that became disabled, and its blur() does nothing; a browser
    // drops it. Passing it through another field leaves the page as the browser does.
    const address = screen.getByLabelText('Адрес');
    act(() => {
      address.focus();
      address.blur();
    });
    expect(document.body).toHaveFocus();

    held.answer();
    await waitFor(() => {
      expect(nameInput).toBeEnabled();
    });
    expect(nameInput).toHaveValue('Новая команда');
    await waitFor(() => {
      expect(nameInput).toHaveFocus();
    });
  });

  it('follows a name changed elsewhere, before and after a save, but keeps an edited one', async () => {
    const { setStoredName } = heldRename({ answerAtOnce: true });
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<WorkspaceRenameSection workspaceSlug={SLUG} />, {
      locale: 'ru',
    });
    const refetchName = async (name: string) => {
      setStoredName(name);
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: getWorkspaceGetBySlugQueryKey(SLUG) });
        // The form hears of the new data in a later task.
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    };
    const save = () => screen.getByRole('button', { name: 'Сохранить' });

    const nameInput = await screen.findByLabelText('Название');
    await refetchName('Чужое имя');
    await waitFor(() => {
      expect(nameInput).toHaveValue('Чужое имя');
    });
    expect(save()).toBeDisabled();

    // The first name is a change again now, so it can be saved.
    await user.clear(nameInput);
    await user.type(nameInput, 'Старая команда');
    expect(save()).toBeEnabled();
    const blinks = vi.fn();
    const observer = new MutationObserver(blinks);
    observer.observe(save(), { attributeFilter: ['disabled'] });
    await refetchName('Ещё одно имя');
    observer.disconnect();
    expect(nameInput).toHaveValue('Старая команда');
    // Save stays enabled all along: a click during the refetch is not lost.
    expect(blinks).not.toHaveBeenCalled();
    expect(save()).toBeEnabled();
    await user.click(save());
    await waitFor(() => {
      expect(toast).toHaveBeenCalledOnce();
    });
    expect(save()).toBeDisabled();

    await refetchName('Имя после сохранения');
    await waitFor(() => {
      expect(nameInput).toHaveValue('Имя после сохранения');
    });
  });

  it('does not let a list read that started before the save bring the old name back', async () => {
    const { held } = heldRename();
    const oldList = holdAnswer(() =>
      HttpResponse.json([{ id: 'ws-1', name: 'Старая команда', slug: SLUG }]),
    );
    const listName = () =>
      queryClient.getQueryData<{ name: string }[]>(getWorkspaceListQueryKey())?.[0]?.name;
    server.use(http.get('*/api/workspaces', oldList.handler));
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<WorkspaceRenameSection workspaceSlug={SLUG} />, {
      locale: 'ru',
    });
    queryClient.setQueryData(getWorkspaceListQueryKey(), [
      { id: 'ws-1', name: 'Старая команда', slug: SLUG },
    ]);
    const nameInput = await screen.findByLabelText('Название');
    await user.clear(nameInput);
    await user.type(nameInput, 'Новая команда{Enter}');
    await held.asked;
    const lateRead = queryClient
      .query({
        queryKey: getWorkspaceListQueryKey(),
        queryFn: () => fetch('http://api.example.invalid/api/workspaces').then((res) => res.json()),
        staleTime: 0,
      })
      .catch(() => undefined);
    await oldList.asked;

    held.answer();
    await waitFor(() => {
      expect(listName()).toBe('Новая команда');
    });
    oldList.answer();
    await lateRead;
    // Longer than the old answer needs to arrive.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(listName()).toBe('Новая команда');
  });

  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('writes nothing and says nothing when answered %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    const { held } = heldRename();
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<WorkspaceRenameSection workspaceSlug={SLUG} />, {
      locale: 'ru',
    });
    const nameInput = await screen.findByLabelText('Название');
    await user.clear(nameInput);
    await user.type(nameInput, 'Новая команда{Enter}');
    await held.asked;

    await leaveFromAnotherTab({ nextUserSignsIn });
    // What the next account has in the same cache.
    const nextList = [{ id: 'ws-1', name: 'Имя у следующего', slug: SLUG }];
    act(() => {
      queryClient.setQueryData(getWorkspaceListQueryKey(), nextList);
    });
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(queryClient.getQueryData(getWorkspaceListQueryKey())).toEqual(nextList);
    expect(queryClient.getQueryState(getWorkspaceListQueryKey())?.isInvalidated).toBe(false);
    expect(toast).not.toHaveBeenCalled();
  });

  it('says that the name may have been saved when the answer is lost, and reads it again', async () => {
    const { setStoredName } = heldRename();
    server.use(
      http.patch(DETAILS_URL, () => {
        setStoredName('Новая команда');
        return HttpResponse.error();
      }),
    );
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<WorkspaceRenameSection workspaceSlug={SLUG} />, {
      locale: 'ru',
    });
    const nameInput = await screen.findByLabelText('Название');
    await user.clear(nameInput);
    await user.type(nameInput, 'Новая команда{Enter}');

    expect(await screen.findByRole('alert')).toHaveTextContent('Возможно, название сохранилось');
    await waitFor(() => {
      expect(
        queryClient.getQueryData<{ name: string }>(getWorkspaceGetBySlugQueryKey(SLUG))?.name,
      ).toBe('Новая команда');
    });
    expect(nameInput).toHaveValue('Новая команда');
  });

  it('shows only a hint to a member', async () => {
    await postWorkspace();
    ensureSessionHandlers();
    sessionStore.setState({ accessToken: 'msw-member-token' });
    renderWithApi(<WorkspaceRenameSection workspaceSlug={SLUG} />, { locale: 'ru' });

    expect(
      await screen.findByText(
        'Только владелец и администраторы могут менять настройки пространства.',
      ),
    ).toBeVisible();
    expect(screen.queryByLabelText('Название')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Сохранить' })).not.toBeInTheDocument();
  });

  it('shows the forbidden state when the api answers 403', async () => {
    await postWorkspace();
    server.use(
      http.patch(DETAILS_URL, () =>
        HttpResponse.json(
          {
            statusCode: 403,
            code: 'workspace.update_forbidden',
            message: 'Workspace update forbidden',
            error: 'Forbidden',
          },
          { status: 403 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<WorkspaceRenameSection workspaceSlug={SLUG} />, { locale: 'ru' });

    const nameInput = await screen.findByLabelText('Название');
    await user.type(nameInput, ' 2');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Вы не можете изменить это пространство',
    );
    expect(screen.getByRole('link', { name: 'Назад к пространству' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}`,
    );
    expect(screen.queryByLabelText('Название')).not.toBeInTheDocument();
  });

  it('shows a save error and keeps the entered name', async () => {
    await postWorkspace();
    server.use(
      http.patch(DETAILS_URL, () =>
        HttpResponse.json({ statusCode: 500, message: 'Internal server error' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<WorkspaceRenameSection workspaceSlug={SLUG} />, { locale: 'ru' });

    const nameInput = await screen.findByLabelText('Название');
    await user.clear(nameInput);
    await user.type(nameInput, 'Новая команда');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Сервер ответил ошибкой');
    expect(nameInput).toHaveValue('Новая команда');
  });

  it('validates the name without sending a request', async () => {
    let patches = 0;
    await postWorkspace();
    server.use(
      http.patch(DETAILS_URL, () => {
        patches += 1;
        return HttpResponse.json({ id: 'ws-1', name: 'X', slug: SLUG });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<WorkspaceRenameSection workspaceSlug={SLUG} />, { locale: 'ru' });

    const nameInput = await screen.findByLabelText('Название');
    await user.clear(nameInput);
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));

    expect(await screen.findByText('Введите название пространства')).toBeVisible();
    fireEvent.change(nameInput, { target: { value: 'x'.repeat(81) } });
    expect(await screen.findByText('Название — не длиннее 80 символов')).toBeVisible();
    fireEvent.change(nameInput, { target: { value: 'A\0B' } });
    expect(await screen.findByText('Не должно содержать нулевой символ.')).toBeVisible();
    expect(patches).toBe(0);
  });

  it('labels the fields in English', async () => {
    await fetch('http://api.example.invalid/api/workspaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Old Team', slug: 'en-team' }),
    });
    renderWithApi(<WorkspaceRenameSection workspaceSlug="en-team" />);

    expect(await screen.findByLabelText('Name')).toHaveValue('Old Team');
    expect(screen.getByLabelText('Address')).toHaveValue('en-team');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });
});
