import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getChannelListQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { CreateChannelForm } from './create-channel-form';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';

const SLUG = 'chan-form';
const KEY = 'WEB';
const CHANNEL_ID = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';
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

function postProject(body: Record<string, unknown>): Promise<Response> {
  return fetch(`http://api.example.invalid/api/workspaces/${SLUG}/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const submitButton = () => screen.getByRole('button', { name: 'Создать канал' });
const nameField = () => screen.getByLabelText(/Название/);
const descriptionField = () => screen.getByLabelText(/Описание/);
const createUrl = `/api/workspaces/${SLUG}/projects/${KEY}/channels`;

describe('CreateChannelForm', () => {
  beforeEach(async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    push.mockClear();
    sessionStore.setState({ accessToken: undefined });
    await postWorkspace({ name: 'Alpha Team', slug: SLUG });
    await postProject({ name: 'Веб приложение', key: KEY });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('renders the header, project subtitle and the fields', async () => {
    renderWithApi(<CreateChannelForm workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });

    expect(screen.getByRole('heading', { name: 'Новый канал' })).toBeInTheDocument();
    expect(await screen.findByText('В проекте Веб приложение')).toBeInTheDocument();
    expect(nameField()).toHaveAttribute('placeholder', 'общий');
    expect(descriptionField()).toHaveAttribute('placeholder', 'О чём этот канал');
  });

  it('speaks English by default: header, fields, validation and the network hint', async () => {
    server.use(http.post(createUrl, () => HttpResponse.error()));
    const user = userEvent.setup();
    renderWithApi(<CreateChannelForm workspaceSlug={SLUG} projectKey={KEY} />);

    expect(screen.getByRole('heading', { name: 'New channel' })).toBeInTheDocument();
    expect(await screen.findByText('In project Веб приложение')).toBeInTheDocument();
    expect(screen.getByLabelText(/Name/)).toHaveAttribute('placeholder', 'general');
    expect(screen.getByLabelText(/Description/)).toHaveAttribute(
      'placeholder',
      'What this channel is about',
    );
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Create channel' }));
    expect(await screen.findByText('Enter a channel name')).toBeInTheDocument();

    await user.type(screen.getByLabelText(/Name/), 'general');
    await user.click(screen.getByRole('button', { name: 'Create channel' }));
    expect(await screen.findByText("Couldn't create the channel")).toBeInTheDocument();
    expect(screen.getByText('Check your internet connection and try again.')).toBeInTheDocument();
  });

  it.each(['PUBLIC', 'PRIVATE'] as const)(
    'creates a %s channel and opens its page',
    async (type) => {
      let posted: unknown;
      server.use(
        http.post(createUrl, async ({ request }) => {
          posted = await request.json();
          return HttpResponse.json(
            { id: CHANNEL_ID, name: 'общий', description: 'О канале', type },
            { status: 201 },
          );
        }),
      );
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(
        <CreateChannelForm workspaceSlug={SLUG} projectKey={KEY} />,
        { locale: 'ru' },
      );
      // The sidebar loaded the list before the form was opened.
      queryClient.setQueryData(getChannelListQueryKey(SLUG, KEY), []);

      await user.type(nameField(), 'общий');
      await user.type(descriptionField(), 'О канале');
      const privateSwitch = screen.getByRole('switch', { name: 'Закрытый канал' });
      expect(privateSwitch).not.toBeChecked();
      if (type === 'PRIVATE') await user.click(privateSwitch);
      await user.click(submitButton());

      await waitFor(() => {
        expect(posted).toEqual({ name: 'общий', description: 'О канале', type });
      });
      expect(push).toHaveBeenCalledWith(`/workspaces/${SLUG}/channels/${CHANNEL_ID}`);
      await waitFor(() => {
        expect(queryClient.getQueryState(getChannelListQueryKey(SLUG, KEY))?.isInvalidated).toBe(
          true,
        );
      });
    },
  );

  it('marks the name field when the api answers 409', async () => {
    server.use(
      http.post(createUrl, () =>
        HttpResponse.json(
          {
            statusCode: 409,
            message: 'Channel name "общий" is already taken',
            error: 'Conflict',
            issues: [{ path: 'name', message: 'This name is already taken' }],
          },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateChannelForm workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });

    await user.type(nameField(), 'общий');
    await user.click(submitButton());

    await waitFor(() => {
      expect(nameField()).toHaveAttribute('aria-invalid', 'true');
      expect(nameField()).toHaveAccessibleDescription(
        'Это название уже занято — придумайте другое',
      );
    });
    expect(nameField()).toHaveFocus();
    expect(push).not.toHaveBeenCalled();
  });

  it('puts 400 issues under the matching fields', async () => {
    server.use(
      http.post(createUrl, () =>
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
    renderWithApi(<CreateChannelForm workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });

    await user.type(nameField(), 'общий');
    await user.type(descriptionField(), 'О канале');
    await user.click(submitButton());

    await waitFor(() => {
      expect(nameField()).toHaveAccessibleDescription('Name is not allowed');
      expect(descriptionField()).toHaveAccessibleDescription('Description is not allowed');
    });
  });

  it('blocks the submit upfront when the project says canCreateChannel: false', async () => {
    server.use(
      http.get(`*/api/workspaces/${SLUG}/projects/${KEY}`, () =>
        HttpResponse.json({
          id: 'p-1',
          name: 'Веб приложение',
          key: KEY,
          description: '',
          canCreateChannel: false,
        }),
      ),
    );
    renderWithApi(<CreateChannelForm workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });

    await waitFor(() => {
      expect(submitButton()).toBeDisabled();
    });
    expect(
      screen.getByText('Создавать каналы могут только участники проекта.'),
    ).toBeInTheDocument();
  });

  it('shows the forbidden banner when the api still answers 403', async () => {
    server.use(
      http.post(createUrl, () =>
        HttpResponse.json(
          { statusCode: 403, message: 'Channel creation forbidden', error: 'Forbidden' },
          { status: 403 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateChannelForm workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });

    await user.type(nameField(), 'общий');
    await user.click(submitButton());

    expect(
      await screen.findByText('Создавать каналы могут только участники проекта.'),
    ).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });

  it('shows a generic banner on a server error and a network hint on transport failure', async () => {
    server.use(
      http.post(createUrl, () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateChannelForm workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });

    await user.type(nameField(), 'общий');
    await user.click(submitButton());
    expect(
      await screen.findByText('Сервер ответил ошибкой. Попробуйте ещё раз чуть позже.'),
    ).toBeInTheDocument();

    server.use(http.post(createUrl, () => HttpResponse.error()));
    await user.click(submitButton());
    expect(
      await screen.findByText('Проверьте подключение к сети и попробуйте ещё раз.'),
    ).toBeInTheDocument();
  });

  it('says to wait, not that the server failed, over the frequency limit (UL-920)', async () => {
    server.use(
      http.post(createUrl, () =>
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
    renderWithApi(<CreateChannelForm workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });

    await user.type(nameField(), 'общий');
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
      http.post(createUrl, async () => {
        await pending;
        answered = true;
        return HttpResponse.json(
          { id: CHANNEL_ID, name: 'общий', description: '', type: 'PUBLIC' },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateChannelForm workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });

    await user.type(nameField(), 'общий');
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
    expect(push).toHaveBeenCalledWith(`/workspaces/${SLUG}/projects/${KEY}`);
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalledWith(`/workspaces/${SLUG}/channels/${CHANNEL_ID}`);
  });

  it('sends one request when the form is submitted twice before the button is disabled', async () => {
    let posts = 0;
    server.use(
      http.post(createUrl, () => {
        posts += 1;
        // What the real api does: the first request creates the channel, a repeat is a conflict.
        return posts === 1
          ? HttpResponse.json(
              { id: CHANNEL_ID, name: 'общий', description: '', type: 'PUBLIC' },
              { status: 201 },
            )
          : HttpResponse.json(
              {
                statusCode: 409,
                message: 'Channel name is already taken',
                error: 'Conflict',
                issues: [{ path: 'name', message: 'This name is already taken' }],
              },
              { status: 409 },
            );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<CreateChannelForm workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });

    await user.type(nameField(), 'общий');
    const form = nameField().closest('form');
    if (!form) throw new Error('no form');
    fireEvent.submit(form);
    fireEvent.submit(form);

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith(`/workspaces/${SLUG}/channels/${CHANNEL_ID}`);
    });
    expect(posts).toBe(1);
    expect(nameField()).not.toHaveAttribute('aria-invalid', 'true');
  });
});

describe('an answer after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('does not navigate %s', async (_name, nextUserSignsIn) => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    startTestSession();
    const held = holdAnswer(() => HttpResponse.json({ id: CHANNEL_ID }, { status: 201 }));
    server.use(http.post(`*${createUrl}`, held.handler));
    const { queryClient } = renderWithApi(
      <CreateChannelForm workspaceSlug={SLUG} projectKey={KEY} />,
      { locale: 'ru' },
    );
    const user = userEvent.setup();
    await user.type(nameField(), 'design');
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
