import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { taskMentionKeys } from '../api/task-mentions';
import { TaskMentionLink } from './task-mention-link';

const SLUG = 'mentions';
const KEY = 'WEB';
const MENTIONS_URL = `/api/workspaces/${SLUG}/projects/${KEY}/tasks/mentions`;

const tasks: Record<string, { title: string; status: string }> = {
  'WEB-1': { title: 'Починить логин', status: 'IN_PROGRESS' },
  'WEB-2': { title: 'Выпустить релиз', status: 'DONE' },
};

/** Every mention request the screen sent, as the list of keys it asked for. */
let requests: string[][];

function useMentionsApi(visible: Record<string, { title: string; status: string }> = tasks) {
  server.use(
    http.get(MENTIONS_URL, ({ request }) => {
      const keys = (new URL(request.url).searchParams.get('keys') ?? '').split(',');
      requests.push(keys);
      return HttpResponse.json(
        keys
          .filter((key) => key in visible)
          .map((key) => ({ key, title: visible[key]!.title, status: visible[key]!.status })),
      );
    }),
  );
}

function Mention({ taskKey }: { taskKey: string }) {
  return (
    <p>
      {'см. '}
      <TaskMentionLink
        workspaceSlug={SLUG}
        projectKey={KEY}
        taskKey={taskKey}
        href={`/workspaces/${SLUG}/projects/${KEY}/tasks/${taskKey}`}
      >
        {taskKey}
      </TaskMentionLink>
    </p>
  );
}

describe('TaskMentionLink', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
    requests = [];
  });

  it('shows the title and the current status next to the key link', async () => {
    useMentionsApi();

    renderWithApi(<Mention taskKey="WEB-1" />, { locale: 'ru' });

    expect(await screen.findByText('В работе')).toBeInTheDocument();
    expect(screen.getByTestId('task-mention-title')).toHaveTextContent('Починить логин');
    const link = screen.getByRole('link', { name: 'WEB-1 Починить логин' });
    expect(link).toHaveAttribute('href', `/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-1`);
  });

  it('asks for every mention on the screen in one request, each key once', async () => {
    useMentionsApi();

    renderWithApi(
      <>
        <Mention taskKey="WEB-1" />
        <Mention taskKey="WEB-2" />
        <Mention taskKey="WEB-1" />
        <Mention taskKey="WEB-9" />
      </>,
      { locale: 'ru' },
    );

    expect(await screen.findByText('Готово')).toBeInTheDocument();
    expect(screen.getAllByText('В работе')).toHaveLength(2);
    expect(requests).toHaveLength(1);
    expect([...requests[0]!].sort()).toEqual(['WEB-1', 'WEB-2', 'WEB-9']);
  });

  it('does not ask for a key too long to be a task number', async () => {
    useMentionsApi();

    renderWithApi(
      <>
        <Mention taskKey={`WEB-1${'0'.repeat(20)}`} />
        <Mention taskKey="WEB-1" />
      </>,
      { locale: 'ru' },
    );

    expect(await screen.findByText('В работе')).toBeInTheDocument();
    expect(requests).toEqual([['WEB-1']]);
  });

  it('leaves a key that names no task as plain text', async () => {
    useMentionsApi();

    renderWithApi(<Mention taskKey="WEB-9" />, { locale: 'ru' });

    await waitFor(() => {
      expect(screen.queryByRole('link')).not.toBeInTheDocument();
    });
    expect(screen.getByText('WEB-9')).toBeInTheDocument();
  });

  it('reveals neither the title nor the status of a task the reader may not see', async () => {
    // The api answers a hidden task exactly like a missing one: it is absent.
    useMentionsApi({});

    renderWithApi(<Mention taskKey="WEB-1" />, { locale: 'ru' });

    await waitFor(() => {
      expect(requests).toHaveLength(1);
    });
    await waitFor(() => {
      expect(screen.queryByRole('link')).not.toBeInTheDocument();
    });
    expect(screen.queryByText('Починить логин')).not.toBeInTheDocument();
    expect(screen.queryByText('В работе')).not.toBeInTheDocument();
  });

  it('keeps the plain link while the status loads and when it cannot be read', async () => {
    server.use(
      http.get(MENTIONS_URL, () =>
        HttpResponse.json(
          { statusCode: 500, code: 'server.internal', message: 'Internal server error' },
          { status: 500 },
        ),
      ),
    );

    const { queryClient } = renderWithApi(<Mention taskKey="WEB-1" />, { locale: 'ru' });

    const link = screen.getByRole('link', { name: 'WEB-1' });
    expect(link).toHaveAttribute('data-task-key', 'WEB-1');
    // After the failed read the link stays, without a status.
    await waitFor(() => {
      expect(queryClient.getQueryState(taskMentionKeys.one(SLUG, KEY, 'WEB-1'))?.status).toBe(
        'error',
      );
    });
    expect(screen.getByRole('link', { name: 'WEB-1' })).toBeInTheDocument();
    expect(screen.queryByText('В работе')).not.toBeInTheDocument();
  });
});
