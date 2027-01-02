import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { getProjectListQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { ensureSessionHandlers, sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { CreateProjectForm } from './create-project-form';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';

const SLUG = 'proj-form';
const push = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));

function postWorkspace(body: unknown): Promise<Response> {
  return fetch('http://api.example.invalid/api/workspaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const submitButton = () => screen.getByRole('button', { name: 'Создать проект' });
const nameField = () => screen.getByLabelText(/Название/);
const keyField = () => screen.getByLabelText(/Ключ/);
const descriptionField = () => screen.getByLabelText(/Описание/);

async function seedWorkspace(slug = SLUG) {
  await postWorkspace({ name: 'Alpha Team', slug });
}

describe('CreateProjectForm', () => {
  beforeEach(async () => {
    push.mockClear();
    sessionStore.setState({ accessToken: undefined });
    await seedWorkspace();
  });

  it('renders the header, workspace subtitle, info banner and the fields', async () => {
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    expect(screen.getByRole('heading', { name: 'Новый проект' })).toBeInTheDocument();
    expect(await screen.findByText('В пространстве Alpha Team')).toBeInTheDocument();
    expect(
      screen.getByText(/Ключ \(например, PL\) используется в номерах задач: PL-42/),
    ).toBeInTheDocument();
    expect(nameField()).toHaveAttribute('placeholder', `${PRODUCT_DISPLAY_NAME} App`);
    expect(keyField()).toHaveAttribute('placeholder', 'PL');
    expect(descriptionField()).toHaveAttribute('placeholder', 'О чём этот проект');
  });

  it('suggests the key from the name until it is edited by hand', async () => {
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(nameField(), 'Веб приложение');
    expect(keyField()).toHaveValue('VP');

    await user.clear(keyField());
    await user.type(keyField(), 'CUSTOM');
    await user.type(nameField(), ' другое имя');
    // Once touched, the field is the user's: suggestions stop.
    expect(keyField()).toHaveValue('CUSTOM');
  });

  it('suggests no key while the name gives less than two characters', async () => {
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(nameField(), 'В');
    // "V" alone fails the key pattern: nothing is offered instead of an invalid key.
    expect(keyField()).toHaveValue('');
    await user.type(nameField(), 'е');
    expect(keyField()).toHaveValue('VE');
    // Deleting back to one letter withdraws the suggestion again.
    await user.type(nameField(), '{Backspace}');
    expect(keyField()).toHaveValue('');
  });

  it('keeps a hand-typed key when the suggestion becomes empty', async () => {
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(nameField(), 'Ве');
    await user.clear(keyField());
    await user.type(keyField(), 'MINE');
    await user.type(nameField(), '{Backspace}');
    expect(keyField()).toHaveValue('MINE');
  });

  it('uppercases the key while it is typed and when it is pasted', async () => {
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(keyField(), 'web');
    expect(keyField()).toHaveValue('WEB');
    // A lowercase key is not an error any more: nothing to complain about after blur.
    await user.tab();
    expect(screen.queryByText(/Заглавная латиница/)).not.toBeInTheDocument();

    await user.clear(keyField());
    await user.click(keyField());
    await user.paste('mob2');
    expect(keyField()).toHaveValue('MOB2');

    // Typed by hand, even in lowercase, the key is the user's: the name no longer overwrites it.
    await user.type(nameField(), 'Веб приложение');
    expect(keyField()).toHaveValue('MOB2');
  });

  it('keeps the caret in place when a letter is typed in the middle of the key', async () => {
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(keyField(), 'wb');
    await user.type(keyField(), 'e', { initialSelectionStart: 1, initialSelectionEnd: 1 });
    expect(keyField()).toHaveValue('WEB');
    expect((keyField() as HTMLInputElement).selectionStart).toBe(2);
    // The next letter goes after the previous one, not to the end of the field.
    await user.keyboard('x');
    expect(keyField()).toHaveValue('WEXB');
  });

  it('sends the uppercased key', async () => {
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(nameField(), 'Сайт');
    await user.clear(keyField());
    await user.type(keyField(), 'site ');
    await user.click(screen.getByRole('button', { name: 'Создать проект' }));

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith(`/workspaces/${SLUG}/projects/SITE`);
    });
  });

  it('does not restart the suggestion after the field is cleared by hand', async () => {
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(nameField(), 'Веб приложение');
    await user.clear(keyField());
    await user.type(nameField(), '2');
    // Cleared by hand ≠ untouched: the field stays empty, no suggestion jumps back in.
    expect(keyField()).toHaveValue('');
  });

  it('creates the project, invalidates the list and opens the project page', async () => {
    let posted: unknown;
    server.use(
      http.post('/api/workspaces/:slug/projects', async ({ request }) => {
        posted = await request.json();
        return HttpResponse.json(
          { id: 'p-1', name: 'Веб приложение', key: 'VP', description: 'О проекте' },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, {
      locale: 'ru',
    });
    // The sidebar loaded the list before the form was opened.
    queryClient.setQueryData(getProjectListQueryKey(SLUG), []);

    await user.type(nameField(), 'Веб приложение');
    await user.type(descriptionField(), 'О проекте');
    await user.click(submitButton());

    await waitFor(() => {
      expect(posted).toEqual({
        name: 'Веб приложение',
        key: 'VP',
        description: 'О проекте',
      });
    });
    expect(push).toHaveBeenCalledWith('/workspaces/proj-form/projects/VP');
    await waitFor(() => {
      expect(queryClient.getQueryState(getProjectListQueryKey(SLUG))?.isInvalidated).toBe(true);
    });
  });

  it('marks the key field when the api answers 409', async () => {
    server.use(
      http.post('/api/workspaces/:slug/projects', () =>
        HttpResponse.json(
          {
            statusCode: 409,
            message: 'Project key "VP" is already taken',
            error: 'Conflict',
            issues: [{ path: 'key', message: 'This key is already taken' }],
          },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(nameField(), 'Веб приложение');
    await user.click(submitButton());

    await waitFor(() => {
      expect(keyField()).toHaveAttribute('aria-invalid', 'true');
      expect(keyField()).toHaveAccessibleDescription('Этот ключ уже занят — придумайте другой');
    });
    expect(keyField()).toHaveFocus();
    expect(push).not.toHaveBeenCalled();
  });

  it('marks a key typed with a space around it when the api answers 409', async () => {
    let posted: unknown;
    server.use(
      http.post('/api/workspaces/:slug/projects', async ({ request }) => {
        posted = await request.json();
        return HttpResponse.json(
          {
            statusCode: 409,
            message: 'Project key is already in use',
            error: 'Conflict',
            issues: [{ path: 'key', message: 'This key is already taken' }],
          },
          { status: 409 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(nameField(), 'Веб приложение');
    await user.clear(keyField());
    // The schema trims the key before it is sent; the field still holds the space.
    await user.type(keyField(), 'WEB ');
    await user.click(submitButton());

    await waitFor(() => {
      expect(posted).toMatchObject({ key: 'WEB' });
      expect(keyField()).toHaveAccessibleDescription('Этот ключ уже занят — придумайте другой');
    });
  });

  it('puts 400 issues under the matching fields', async () => {
    server.use(
      http.post('/api/workspaces/:slug/projects', () =>
        HttpResponse.json(
          {
            statusCode: 400,
            message: 'Validation failed',
            issues: [
              { path: 'name', message: 'Name is not allowed' },
              { path: 'description', message: 'Description is not allowed' },
            ],
          },
          { status: 400 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(nameField(), 'Веб приложение');
    await user.type(descriptionField(), 'О проекте');
    await user.click(submitButton());

    await waitFor(() => {
      expect(nameField()).toHaveAccessibleDescription('Name is not allowed');
      expect(descriptionField()).toHaveAccessibleDescription('Description is not allowed');
    });
  });

  it('blocks the submit upfront when the workspace says canCreateProject: false', async () => {
    ensureSessionHandlers();
    sessionStore.setState({ accessToken: 'msw-member-token' });
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await waitFor(() => {
      expect(submitButton()).toBeDisabled();
    });
    expect(
      screen.getByText('Создавать проекты могут только владельцы и администраторы пространства.'),
    ).toBeInTheDocument();
  });

  it('shows the forbidden banner when the api still answers 403', async () => {
    server.use(
      http.post('/api/workspaces/:slug/projects', () =>
        HttpResponse.json(
          { statusCode: 403, message: 'Project creation forbidden', error: 'Forbidden' },
          { status: 403 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(nameField(), 'Веб приложение');
    await user.click(submitButton());

    expect(
      await screen.findByText(
        'Создавать проекты могут только владельцы и администраторы пространства.',
      ),
    ).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });

  it('shows a generic banner on a server error and a network hint on transport failure', async () => {
    server.use(
      http.post('/api/workspaces/:slug/projects', () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(nameField(), 'Веб приложение');
    await user.click(submitButton());
    expect(
      await screen.findByText('Сервер ответил ошибкой. Попробуйте ещё раз чуть позже.'),
    ).toBeInTheDocument();

    server.use(http.post('/api/workspaces/:slug/projects', () => HttpResponse.error()));
    await user.click(submitButton());
    expect(
      await screen.findByText('Проверьте подключение к сети и попробуйте ещё раз.'),
    ).toBeInTheDocument();
  });

  it('says to wait, not that the server failed, over the frequency limit (UL-920)', async () => {
    server.use(
      http.post('/api/workspaces/:slug/projects', () =>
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
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(nameField(), 'Веб приложение');
    await user.click(submitButton());
    expect(
      await screen.findByText('Слишком много действий подряд. Попробуйте через несколько секунд.'),
    ).toBeInTheDocument();
  });

  it('does not navigate when the answer arrives after Отмена', async () => {
    let answered = false;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post('/api/workspaces/:slug/projects', async () => {
        await pending;
        answered = true;
        return HttpResponse.json(
          { id: 'p-1', name: 'Веб приложение', key: 'VP', description: '' },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(nameField(), 'Веб приложение');
    await user.click(submitButton());
    await user.click(screen.getByRole('button', { name: 'Отмена' }));
    release();

    // The stale success must not navigate anywhere after the cancel push.
    await waitFor(() => {
      expect(answered).toBe(true);
    });
    // Flush the response through react-query into the component's continuation.
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(push).toHaveBeenCalledWith('/workspaces/proj-form');
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalledWith('/workspaces/proj-form/projects/VP');
  });

  it('does not navigate when the answer arrives after the form is left another way', async () => {
    let answered = false;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post('/api/workspaces/:slug/projects', async () => {
        await pending;
        answered = true;
        return HttpResponse.json(
          { id: 'p-1', name: 'Веб приложение', key: 'VP', description: '' },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    const { unmount } = renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(nameField(), 'Веб приложение');
    await user.click(submitButton());
    // A link in the header, the browser's back button: the page is replaced, no «Отмена».
    unmount();
    release();

    await waitFor(() => {
      expect(answered).toBe(true);
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(push).not.toHaveBeenCalled();
  });

  it('disables the submit button while the request runs', async () => {
    let release!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    server.use(http.post('/api/workspaces/:slug/projects', () => pending));
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(nameField(), 'Веб приложение');
    await user.click(submitButton());
    await waitFor(() => {
      expect(submitButton()).toBeDisabled();
    });

    release(
      HttpResponse.json(
        { id: 'p-1', name: 'Веб приложение', key: 'VP', description: '' },
        { status: 201 },
      ),
    );
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/workspaces/proj-form/projects/VP');
    });
  });

  it('sends one request when the form is submitted twice before the button is disabled', async () => {
    let posts = 0;
    server.use(
      http.post('/api/workspaces/:slug/projects', () => {
        posts += 1;
        // What the real api does: the first request creates the project, a repeat is a conflict.
        return posts === 1
          ? HttpResponse.json(
              { id: 'p-1', name: 'Веб приложение', key: 'VP', description: '' },
              { status: 201 },
            )
          : HttpResponse.json(
              {
                statusCode: 409,
                message: 'Project key is already in use',
                error: 'Conflict',
                issues: [{ path: 'key', message: 'This key is already taken' }],
              },
              { status: 409 },
            );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    await user.type(nameField(), 'Веб приложение');
    const form = nameField().closest('form');
    if (!form) throw new Error('no form');
    fireEvent.submit(form);
    fireEvent.submit(form);

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/workspaces/proj-form/projects/VP');
    });
    expect(posts).toBe(1);
    expect(keyField()).not.toHaveAttribute('aria-invalid', 'true');
  });
});

describe('CreateProjectForm — validation messages', () => {
  beforeEach(async () => {
    push.mockClear();
    sessionStore.setState({ accessToken: undefined });
    await seedWorkspace();
  });

  it('explains every invalid field in Russian, with the contract limits', async () => {
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, { locale: 'ru' });

    fireEvent.change(descriptionField(), { target: { value: 'x'.repeat(1001) } });
    await user.type(keyField(), '1');
    await user.click(submitButton());

    expect(await screen.findByText('Введите название проекта')).toBeVisible();
    expect(
      screen.getByText('Заглавная латиница и цифры, 2–10 символов, начинается с буквы'),
    ).toBeVisible();
    expect(screen.getByText('Описание — не длиннее 1000 символов')).toBeVisible();

    fireEvent.change(nameField(), { target: { value: 'x'.repeat(81) } });
    expect(await screen.findByText('Название — не длиннее 80 символов')).toBeVisible();
  });

  it('speaks English in English', async () => {
    const user = userEvent.setup();
    renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />);

    expect(screen.getByRole('heading', { name: 'New project' })).toBeVisible();
    expect(await screen.findByText('In workspace Alpha Team')).toBeVisible();
    expect(screen.getByLabelText(/Description/)).toHaveAttribute(
      'placeholder',
      'What this project is about',
    );

    fireEvent.change(screen.getByLabelText(/Description/), {
      target: { value: 'x'.repeat(1001) },
    });
    await user.click(screen.getByRole('button', { name: 'Create project' }));

    expect(await screen.findByText('Enter a project name')).toBeVisible();
    expect(screen.getByText('Description must be 1000 characters or fewer')).toBeVisible();
  });
});

describe('an answer after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('does not navigate %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    const held = holdAnswer(() => HttpResponse.json({ key: 'PL' }, { status: 201 }));
    server.use(http.post(`*/api/workspaces/${SLUG}/projects`, held.handler));
    const { queryClient } = renderWithApi(<CreateProjectForm workspaceSlug={SLUG} />, {
      locale: 'ru',
    });
    const user = userEvent.setup();
    await user.type(nameField(), 'Platform');
    await user.click(submitButton());
    await held.asked;

    await leaveFromAnotherTab({ nextUserSignsIn });
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(push).not.toHaveBeenCalled();
  });
});
