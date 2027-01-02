import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkspaceListQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { CreateWorkspaceForm } from './create-workspace-form';

const push = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));

const continueButton = () => screen.getByRole('button', { name: 'Продолжить' });
const openButton = () => screen.getByRole('button', { name: 'Открыть пространство' });
const backButton = () => screen.getByRole('button', { name: 'Назад' });

describe('CreateWorkspaceForm', () => {
  beforeEach(() => {
    push.mockClear();
  });

  it('creates the workspace on step 1 and opens it from step 2', async () => {
    let posted: unknown;
    server.use(
      http.post('/api/workspaces', async ({ request }) => {
        posted = await request.json();
        return HttpResponse.json(
          { id: 'ws-1', name: 'Команда маркетинга', slug: 'komanda-marketinga' },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    await user.type(screen.getByLabelText(/Название/), 'Команда маркетинга');
    expect(screen.getByLabelText(/Адрес/)).toHaveValue('komanda-marketinga');

    await user.click(continueButton());

    await waitFor(() => {
      expect(posted).toEqual({ name: 'Команда маркетинга', slug: 'komanda-marketinga' });
    });
    expect(await screen.findByText('Пригласите участников')).toBeVisible();
    expect(screen.getByText('Шаг 2 из 2 — Команда маркетинга')).toBeVisible();
    expect(push).not.toHaveBeenCalled();

    await user.click(openButton());
    expect(push).toHaveBeenCalledWith('/workspaces/komanda-marketinga');
  });

  it('offers an invite link for the created workspace on step 2', async () => {
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    await user.type(screen.getByLabelText(/Название/), 'My Team');
    await user.click(continueButton());

    await waitFor(() => {
      expect(screen.getByLabelText('Invite-ссылка')).toHaveDisplayValue(/\/invite#/);
    });
  });

  it('goes back to step 1 keeping the entered values', async () => {
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    await user.type(screen.getByLabelText(/Название/), 'Back Team');
    await user.click(continueButton());
    expect(await screen.findByText('Пригласите участников')).toBeVisible();

    await user.click(backButton());

    expect(screen.getByLabelText(/Название/)).toHaveValue('Back Team');
    expect(screen.getByLabelText(/Адрес/)).toHaveValue('back-team');
    expect(screen.getByText('Шаг 1 из 2 — название и адрес')).toBeVisible();
  });

  it('re-enters step 2 without a second create when the values are unchanged', async () => {
    let posts = 0;
    server.use(
      http.post('/api/workspaces', () => {
        posts += 1;
        return HttpResponse.json(
          { id: 'ws-1', name: 'Repeat Team', slug: 'repeat-team' },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    await user.type(screen.getByLabelText(/Название/), 'Repeat Team');
    await user.click(continueButton());
    expect(await screen.findByText('Пригласите участников')).toBeVisible();
    expect(posts).toBe(1);

    await user.click(backButton());
    await user.click(continueButton());

    expect(await screen.findByText('Пригласите участников')).toBeVisible();
    expect(posts).toBe(1);
  });

  it('drops the banner of a failed attempt when re-entering step 2 with the created values', async () => {
    let posts = 0;
    server.use(
      http.post('/api/workspaces', () => {
        posts += 1;
        return posts === 1
          ? HttpResponse.json({ id: 'ws-1', name: 'Team A', slug: 'team-a' }, { status: 201 })
          : HttpResponse.json(
              { statusCode: 500, message: 'Internal server error' },
              { status: 500 },
            );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });
    const nameInput = screen.getByLabelText(/Название/);
    const slugInput = screen.getByLabelText(/Адрес/);

    await user.type(nameInput, 'Team A');
    await user.click(continueButton());
    expect(await screen.findByText('Пригласите участников')).toBeVisible();

    await user.click(backButton());
    await user.clear(nameInput);
    await user.type(nameInput, 'Team B');
    await user.clear(slugInput);
    await user.type(slugInput, 'team-b');
    await user.click(continueButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось создать пространство');

    await user.clear(nameInput);
    await user.type(nameInput, 'Team A');
    await user.clear(slugInput);
    await user.type(slugInput, 'team-a');
    await user.click(continueButton());

    expect(await screen.findByText('Пригласите участников')).toBeVisible();
    expect(screen.queryByText('Не удалось создать пространство')).not.toBeInTheDocument();
    expect(posts).toBe(2);
  });

  it('marks the cached workspace list stale after a successful create', async () => {
    server.use(
      http.post('/api/workspaces', () =>
        HttpResponse.json({ id: 'ws-1', name: 'My Team', slug: 'my-team' }, { status: 201 }),
      ),
    );
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });
    // The shell's switcher loaded the list before the form was opened.
    queryClient.setQueryData(getWorkspaceListQueryKey(), []);

    await user.type(screen.getByLabelText(/Название/), 'My Team');
    await user.click(continueButton());

    expect(await screen.findByText('Пригласите участников')).toBeVisible();
    expect(queryClient.getQueryState(getWorkspaceListQueryKey())?.isInvalidated).toBe(true);
  });

  it('stops suggesting once the address was edited by hand', async () => {
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    const slug = screen.getByLabelText(/Адрес/);
    await user.type(slug, 'hq');
    await user.type(screen.getByLabelText(/Название/), 'Команда маркетинга');

    expect(slug).toHaveValue('hq');
  });

  it('does not bring the suggestion back after the address was fully cleared', async () => {
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    await user.type(screen.getByLabelText(/Название/), 'Команда маркетинга');
    const slug = screen.getByLabelText(/Адрес/);
    await user.clear(slug);
    await user.type(screen.getByLabelText(/Название/), ' и продажи');

    expect(slug).toHaveValue('');
  });

  it('shows validation errors and stays on step 1', async () => {
    let posts = 0;
    server.use(
      http.post('/api/workspaces', () => {
        posts += 1;
        return HttpResponse.json({}, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    const slug = screen.getByLabelText(/Адрес/);
    await user.clear(slug);
    await user.type(slug, 'плохой адрес!');
    await user.click(continueButton());

    expect(
      await screen.findByText('Только латиница, цифры и дефис, без дефиса в начале и в конце'),
    ).toBeVisible();
    expect(screen.queryByText('Пригласите участников')).not.toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
    expect(posts).toBe(0);
  });

  it('shows a taken-slug error on the address field', async () => {
    server.use(
      http.post('/api/workspaces', () =>
        HttpResponse.json(
          {
            statusCode: 409,
            message: 'Workspace slug is already taken',
            error: 'Conflict',
            issues: [{ path: 'slug', message: 'This slug is already taken' }],
          },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    await user.type(screen.getByLabelText(/Название/), 'My Team');
    await user.click(continueButton());

    expect(await screen.findByText('Этот адрес уже занят — придумайте другой')).toBeVisible();
    // Keyboard and screen-reader users land on the field they have to fix.
    expect(screen.getByLabelText(/Адрес/)).toHaveFocus();
    expect(screen.queryByText('Пригласите участников')).not.toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });

  it('drops the taken-slug error once the name suggests another address', async () => {
    server.use(
      http.post('/api/workspaces', () =>
        HttpResponse.json(
          { statusCode: 409, message: 'Workspace slug is already taken', error: 'Conflict' },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    await user.type(screen.getByLabelText(/Название/), 'My Team');
    await user.click(continueButton());
    expect(await screen.findByText('Этот адрес уже занят — придумайте другой')).toBeVisible();

    await user.type(screen.getByLabelText(/Название/), ' 2');

    expect(screen.getByLabelText(/Адрес/)).toHaveValue('my-team-2');
    await waitFor(() => {
      expect(
        screen.queryByText('Этот адрес уже занят — придумайте другой'),
      ).not.toBeInTheDocument();
    });
  });

  it('does not put a taken-slug error next to an address changed during the request', async () => {
    let release: () => void = () => {};
    server.use(
      http.post('/api/workspaces', async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return HttpResponse.json(
          { statusCode: 409, message: 'Workspace slug is already taken', error: 'Conflict' },
          { status: 409 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    await user.type(screen.getByLabelText(/Название/), 'My Team');
    const submit = continueButton();
    await user.click(submit);
    await waitFor(() => expect(submit).toBeDisabled());
    await user.type(screen.getByLabelText(/Адрес/), '-2');
    release();

    await waitFor(() => expect(submit).toBeEnabled());
    expect(screen.getByLabelText(/Адрес/)).toHaveValue('my-team-2');
    expect(screen.queryByText('Этот адрес уже занят — придумайте другой')).not.toBeInTheDocument();
  });

  it('puts the field issues of a 400 next to their fields', async () => {
    server.use(
      http.post('/api/workspaces', () =>
        HttpResponse.json(
          {
            statusCode: 400,
            message: 'Validation failed',
            issues: [{ path: 'name', message: 'Название не подходит' }],
          },
          { status: 400 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    await user.type(screen.getByLabelText(/Название/), 'My Team');
    await user.click(continueButton());

    expect(await screen.findByText('Название не подходит')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not put a 400 field issue next to a name changed during the request', async () => {
    let release: () => void = () => {};
    server.use(
      http.post('/api/workspaces', async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return HttpResponse.json(
          {
            statusCode: 400,
            message: 'Validation failed',
            issues: [{ path: 'name', message: 'Название не подходит' }],
          },
          { status: 400 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    await user.type(screen.getByLabelText(/Название/), 'My Team');
    const submit = continueButton();
    await user.click(submit);
    await waitFor(() => expect(submit).toBeDisabled());
    await user.type(screen.getByLabelText(/Название/), ' 2');
    release();

    await waitFor(() => expect(submit).toBeEnabled());
    expect(screen.queryByText('Название не подходит')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not blame the network when the server answers with an error', async () => {
    server.use(
      http.post('/api/workspaces', () =>
        HttpResponse.json({ statusCode: 500, message: 'Internal server error' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    await user.type(screen.getByLabelText(/Название/), 'My Team');
    await user.click(continueButton());

    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent('Сервер ответил ошибкой');
    expect(banner).not.toHaveTextContent('подключение к сети');
  });

  it('says to wait, not that the server failed, over the frequency limit (UL-920)', async () => {
    server.use(
      http.post('/api/workspaces', () =>
        HttpResponse.json(
          {
            statusCode: 429,
            code: 'request.rate_limited',
            message: 'Too many requests, retry later',
            retryAfterMs: 1000,
          },
          { status: 429 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    await user.type(screen.getByLabelText(/Название/), 'My Team');
    await user.click(continueButton());
    expect(
      await screen.findByText('Слишком много действий подряд. Попробуйте через несколько секунд.'),
    ).toBeInTheDocument();
  });

  it('shows a banner on a network error and keeps the entered values', async () => {
    server.use(http.post('/api/workspaces', () => HttpResponse.error()));
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    await user.type(screen.getByLabelText(/Название/), 'My Team');
    await user.click(continueButton());

    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось создать пространство');
    expect(screen.getByLabelText(/Название/)).toHaveValue('My Team');
    expect(push).not.toHaveBeenCalled();

    // The banner describes the failed request: it goes away once the form itself is invalid.
    await user.clear(screen.getByLabelText(/Название/));
    await user.click(continueButton());
    expect(await screen.findByText('Введите название пространства')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('stays on the list when the user cancelled while the request was in flight', async () => {
    let release: () => void = () => {};
    server.use(
      http.post('/api/workspaces', async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return HttpResponse.json({ id: 'ws-1', name: 'My Team', slug: 'my-team' }, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    await user.type(screen.getByLabelText(/Название/), 'My Team');
    const submit = continueButton();
    await user.click(submit);
    await waitFor(() => expect(submit).toBeDisabled());
    await user.click(screen.getByRole('button', { name: 'Отмена' }));
    release();

    // The button leaves its loading state only once the form has handled the late answer:
    // `push` was already called by «Отмена», so it cannot be the signal to wait for.
    await waitFor(() => expect(submit).toBeEnabled());
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith('/workspaces');
    expect(screen.queryByText('Пригласите участников')).not.toBeInTheDocument();
  });

  it('disables the submit while the request is in flight', async () => {
    let release: () => void = () => {};
    server.use(
      http.post('/api/workspaces', async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return HttpResponse.json({ id: 'ws-1', name: 'My Team', slug: 'my-team' }, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />, { locale: 'ru' });

    await user.type(screen.getByLabelText(/Название/), 'My Team');
    const submit = continueButton();
    await user.click(submit);

    await waitFor(() => expect(submit).toBeDisabled());
    release();
    await screen.findByText('Пригласите участников');
  });
});

describe('CreateWorkspaceForm — in English', () => {
  beforeEach(() => {
    push.mockClear();
  });

  it('labels both steps in English', async () => {
    server.use(
      http.post('/api/workspaces', () =>
        HttpResponse.json({ id: 'ws-1', name: 'Marketing', slug: 'marketing' }, { status: 201 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />);

    expect(screen.getByRole('heading', { name: 'Create a workspace' })).toBeVisible();
    expect(screen.getByText('Step 1 of 2 — name and address')).toBeVisible();
    expect(screen.getByPlaceholderText('Marketing team')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeVisible();

    await user.type(screen.getByLabelText(/Name/), 'Marketing');
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByRole('heading', { name: 'Invite members' })).toBeVisible();
    expect(screen.getByText('Step 2 of 2 — Marketing')).toBeVisible();
    expect(
      screen.getByText(
        'The link works only once. You can skip this — you can invite people later too.',
      ),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Back' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Open workspace' })).toBeVisible();
  });

  it('shows validation errors in English', async () => {
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />);

    await user.type(screen.getByLabelText(/Address/), 'bad address!');
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByText('Enter a workspace name')).toBeVisible();
    expect(
      screen.getByText('Only Latin letters, digits and hyphens, no hyphen at the start or end'),
    ).toBeVisible();
  });

  it('shows the taken address in English', async () => {
    server.use(
      http.post('/api/workspaces', () =>
        HttpResponse.json(
          { statusCode: 409, message: 'Workspace slug is already taken', error: 'Conflict' },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateWorkspaceForm />);

    await user.type(screen.getByLabelText(/Name/), 'My Team');
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    expect(
      await screen.findByText('This address is already taken. Choose another one.'),
    ).toBeVisible();
  });
});
