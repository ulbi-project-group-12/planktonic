import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ensureSessionHandlers,
  getWorkspaceGetBySlugQueryKey,
  getWorkspaceListQueryKey,
  sessionStore,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { WorkspaceRenameSection } from './workspace-rename-section';

const SLUG = 'rename-team';
const DETAILS_URL = `*/api/workspaces/${SLUG}`;

function postWorkspace(name = 'Старая команда'): Promise<Response> {
  return fetch('http://api.example.invalid/api/workspaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, slug: SLUG }),
  });
}

afterEach(() => {
  sessionStore.setState({ accessToken: undefined });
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

    expect(await screen.findByRole('alert')).toHaveTextContent('Сохранено');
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
