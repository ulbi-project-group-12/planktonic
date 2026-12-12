import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { TaskLinkedMessages } from './task-linked-messages';

const SLUG = 'team';
const PATH = `/api/workspaces/${SLUG}/projects/WEB/tasks/WEB-12/linked-messages`;
const LIVE = {
  messageId: '0198e99f-5b4d-7b3f-b58f-0e675c876ed1',
  channelId: '0198e99f-5b4d-7b3f-b58f-0e675c876ed2',
  authorName: 'Иван',
  preview: 'Договорились про формат API',
  deleted: false,
  linkedAt: '2026-12-10T10:00:00.000Z',
};
const DELETED = {
  messageId: '0198e99f-5b4d-7b3f-b58f-0e675c876ed3',
  channelId: '0198e99f-5b4d-7b3f-b58f-0e675c876ed2',
  authorName: null,
  preview: null,
  deleted: true,
  linkedAt: '2026-12-10T11:00:00.000Z',
};

function renderBlock() {
  renderWithApi(<TaskLinkedMessages workspaceSlug={SLUG} projectKey="WEB" taskKey="WEB-12" />, {
    locale: 'ru',
  });
}

describe('TaskLinkedMessages', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
  });

  it('shows each linked message with author, text and a link into the channel', async () => {
    server.use(http.get(PATH, () => HttpResponse.json([LIVE])));
    renderBlock();

    expect(await screen.findByText('Договорились про формат API')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Связанные сообщения' })).toBeInTheDocument();
    expect(screen.getByText('Иван')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Открыть в канале' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/channels/${LIVE.channelId}?message=${LIVE.messageId}`,
    );
  });

  it('shows a deleted message as a tombstone without text, and no hidden count', async () => {
    server.use(http.get(PATH, () => HttpResponse.json([DELETED])));
    renderBlock();

    expect(await screen.findByText('Сообщение удалено.')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.queryByText(/скрыт/i)).not.toBeInTheDocument();
  });

  it('says so when nothing is linked', async () => {
    server.use(http.get(PATH, () => HttpResponse.json([])));
    renderBlock();

    expect(await screen.findByText(/Связанных сообщений пока нет/)).toBeInTheDocument();
  });

  it('unlinks a message and refetches the block', async () => {
    let links = [LIVE, DELETED];
    let deleted: string | undefined;
    server.use(
      http.get(PATH, () => HttpResponse.json(links)),
      http.delete(`${PATH}/:messageId`, ({ params }) => {
        deleted = String(params.messageId);
        links = links.filter((link) => link.messageId !== deleted);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    renderBlock();

    const button = await screen.findByRole('button', { name: 'Отвязать сообщение автора Иван' });
    await userEvent.click(button);

    await waitFor(() => {
      expect(screen.queryByText('Договорились про формат API')).not.toBeInTheDocument();
    });
    expect(deleted).toBe(LIVE.messageId);
    const list = screen.getByRole('list');
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
  });

  it('offers a retry when the block fails to load', async () => {
    server.use(
      http.get(PATH, () =>
        HttpResponse.json(
          { statusCode: 500, code: 'server.internal', message: 'error' },
          { status: 500 },
        ),
      ),
    );
    renderBlock();

    expect(
      await screen.findByText('Не удалось загрузить связанные сообщения.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument();
  });
});
